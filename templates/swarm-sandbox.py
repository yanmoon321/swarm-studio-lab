"""Trusted launcher only. No project imports, shells, profiles or fallback execution."""
import ctypes as c
import errno
import os
import resource
import subprocess
import sys

# Python is invoked with -I -S -B, from /, before any candidate is mounted.
# Compile for this Linux ABI. libseccomp's default bad-architecture action kills
# foreign ABIs. A missing rule, namespace or binary is a hard failure.
lib = c.CDLL("libseccomp.so.2")
lib.seccomp_init.restype = c.c_void_p
ctx = c.c_void_p(lib.seccomp_init(0x7FFF0000))  # SCMP_ACT_ALLOW
if not ctx:
    raise RuntimeError("seccomp_init")
for name in (
    "socket", "connect", "bind", "listen", "accept", "accept4", "io_uring_setup",
    "mount", "umount2", "pivot_root", "ptrace", "process_vm_writev", "process_vm_readv",
    "bpf", "perf_event_open", "keyctl", "add_key", "request_key", "setns", "unshare",
    "open_by_handle_at", "userfaultfd", "pidfd_getfd",
):
    number = lib.seccomp_syscall_resolve_name(name.encode("ascii"))
    if number < 0 or lib.seccomp_rule_add(ctx, 0x00050000 | errno.EPERM, number, 0):
        raise RuntimeError("unsupported seccomp rule " + name)
policy = os.memfd_create("swarm-filter")
if lib.seccomp_export_bpf(ctx, policy):
    raise RuntimeError("seccomp_export_bpf")
lib.seccomp_release(ctx)
os.lseek(policy, 0, os.SEEK_SET)

root, millis, deps, *command = sys.argv[1:]
if not command or not root.startswith("/") or os.path.realpath(root) != root or root == "/":
    raise ValueError("sandbox arguments")
# Pin the mount source instead of resolving it again in a child. Only the
# candidate is visible. /mnt, home directories and daemon sockets are absent.
tree = os.open(root, os.O_DIRECTORY | os.O_PATH | os.O_NOFOLLOW)
handles = [tree, policy]
mounts = []
if deps != "-":
    if not deps.endswith("/node_modules") or not os.path.isabs(deps) or os.path.realpath(deps) != deps:
        raise ValueError("dependency root")
    packages = os.open(deps, os.O_DIRECTORY | os.O_PATH | os.O_NOFOLLOW)
    # A sibling mount lets standard ancestor lookup work without adding a
    # link or mount point to a writer or to the original checkout.
    mounts.extend(("--ro-bind-fd", str(packages), "/node_modules"))
    # Vite resolves localhost even when it never opens a socket. Do not
    # expose host configuration or relax seccomp or network namespaces.
    hosts = os.memfd_create("hosts")
    os.write(hosts, b"127.0.0.1 localhost\n::1 localhost\n")
    os.lseek(hosts, 0, os.SEEK_SET)
    mounts.extend(("--ro-bind-data", str(hosts), "/etc/hosts"))
    handles.extend((packages, hosts))
args = [
    "/usr/bin/bwrap", "--die-with-parent", "--new-session", "--unshare-user",
    "--unshare-pid", "--unshare-net", "--unshare-ipc", "--unshare-uts",
    "--disable-userns", "--cap-drop", "ALL", "--seccomp", str(policy),
    "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib",
    "--ro-bind-try", "/usr/lib64", "/usr/lib64",
    "--ro-bind-try", "/usr/share/nodejs", "/usr/share/nodejs",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib64", "/lib64",
    "--ro-bind-fd", str(tree), "/work", *mounts,
    "--proc", "/proc", "--dev", "/dev", "--size", "134217728", "--tmpfs", "/tmp",
    "--remount-ro", "/", "--chdir", "/work", "--clearenv",
    "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8",
    "--setenv", "HOME", "/tmp", "--setenv", "CI", "1",
    "--setenv", "PYTHONDONTWRITEBYTECODE", "1", "--setenv", "npm_config_offline", "true",
]
for name in ("TEMP", "TMP", "TMPDIR"):
    args.extend(("--setenv", name, "/tmp"))
for kind, maximum in ((resource.RLIMIT_CORE, 0), (resource.RLIMIT_NOFILE, 1024),
                      (resource.RLIMIT_NPROC, 512), (resource.RLIMIT_FSIZE, 64 << 20)):
    bound = resource.getrlimit(kind)[1]
    value = maximum if bound == resource.RLIM_INFINITY else min(maximum, bound)
    resource.setrlimit(kind, (value, value))

# Linux enforces the deadline even if the Windows client disconnects.
with subprocess.Popen(args + ["--", *command], pass_fds=handles, env={}) as child:
    try:
        status = child.wait(timeout=int(millis) / 1000)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()
        status = 124
sys.exit(status if status >= 0 else 128 - status)
