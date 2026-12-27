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

def image_args(source, checksum, private):
    # One bounded input stream from the host, never an archive path provided
    # by a project. Nothing extracted on either host filesystem.
    import hashlib
    import json
    import stat
    import zlib

    decoder = zlib.decompressobj(-15)
    data = decoder.decompress(sys.stdin.buffer.read(67 << 20), 66 << 20)
    if (not decoder.eof or decoder.unused_data or
            hashlib.sha256(data).hexdigest() != checksum):
        raise ValueError("invalid dependency image")
    pos = data.index(b"\n", 0, (2 << 20) if private else (512 << 10)) + 1
    index = json.loads(data[:pos])
    if not isinstance(index, list) or len(index) > (12288 if private else 3072):
        raise ValueError("invalid dependency manifest")
    links, seen, directories = [], set(), {""}
    base = "/tmp/node_modules" if private else "/node_modules"
    if private:
        os.mkdir(base, 0o700)
    else:
        mounts.extend(("--dir", base))
    files, size = 0, 0
    for name, item in index:
        parent, _, part = name.rpartition("/")
        if (name in seen or len(name) > 1024 or name.startswith("/") or "\\" in name or "\0" in name
                or part in ("", ".", "..") or parent not in directories):
            raise ValueError("invalid dependency path")
        seen.add(name)
        dest = base + "/" + name
        if item is None:
            directories.add(name)
            if private:
                os.mkdir(dest)
            else:
                mounts.extend(("--dir", dest))
        elif isinstance(item, str):
            if not item or len(item) > 1024 or item.startswith(("/", "-")) or "\\" in item or "\0" in item:
                raise ValueError("invalid package link")
            links.append((item, dest))
        else:
            if type(item) is not int or item < 0 or pos + item > len(data):
                raise ValueError("invalid package entry")
            files += 1
            size += item
            if files > (8192 if private else 864) or size > (64 << 20):
                raise ValueError("package limits exceeded")
            view = memoryview(data)[pos:pos + item]
            pos += item
            mode = "0444"
            # Keep native binaries and scripts executable only where the
            # original mount permits it. Do not follow a package link.
            if view[:4] == b"\x7fELF" or view[:2] == b"#!":
                check = os.dup(source)
                try:
                    for segment in name.split("/"):
                        child = os.open(segment, os.O_PATH | os.O_NOFOLLOW, dir_fd=check)
                        os.close(check)
                        check = child
                    real = os.fstat(check)
                    if not stat.S_ISREG(real.st_mode) or real.st_size != item:
                        raise ValueError("executable changed")
                    if os.access("/proc/self/fd/" + str(check), os.X_OK):
                        mode = "0555"
                finally:
                    os.close(check)
            if private:
                with open(dest, 'xb') as f:
                    if f.write(view) != item:
                        raise ValueError("incomplete package")
                    os.fchmod(f.fileno(), int(mode, 8))
                continue
            handle = os.memfd_create("swarm-package")
            if os.write(handle, view) != item:
                raise ValueError("incomplete package")
            os.lseek(handle, 0, os.SEEK_SET)
            handles.append(handle)
            mounts.extend(("--perms", mode, "--file", str(handle), dest))
    if pos != len(data):
        raise ValueError("trailing package bytes")
    # Install links *last*. No construction operation ever walks a link.
    for target, dest in links:
        if private:
            os.symlink(target, dest)
        else:
            mounts.extend(("--symlink", target, dest))
    if private:
        package_tree = os.open(base, os.O_DIRECTORY | os.O_PATH | os.O_NOFOLLOW)
        handles.append(package_tree)
        mounts.extend(("--ro-bind-fd", str(package_tree), "/node_modules"))

def launch(argv, fds):
    with subprocess.Popen(argv, pass_fds=fds, env={}) as child:
        try:
            status = child.wait(timeout=int(millis) / 1000)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
            status = 124
    sys.exit(status if status >= 0 else 128 - status)

system = [
    "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib",
    "--ro-bind-try", "/usr/lib64", "/usr/lib64",
    "--ro-bind-try", "/usr/share/nodejs", "/usr/share/nodejs",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib64", "/lib64",
]
isolate = [
    "/usr/bin/bwrap", "--die-with-parent", "--new-session", "--unshare-user",
    "--unshare-pid", "--unshare-net", "--unshare-ipc", "--unshare-uts",
    "--cap-drop", "ALL",
]

root, millis, deps, image, *command = sys.argv[1:]
probe = image == "probe-tree" and root == "/usr/bin" and deps == "-"
prepare = image.startswith("tree:")
private = image.startswith("private:")
if private and (root != "/work" or deps != "/source/node_modules"):
    raise ValueError("invalid preparation scope")
if private or prepare:
    image = image.partition(":")[2]
if not probe and (private or prepare or image != "-") and (
        deps == "-" or len(image) != 64 or any(ch not in "0123456789abcdef" for ch in image)):
    raise ValueError("dependency image arguments")
if not command or not root.startswith("/") or os.path.realpath(root) != root or root == "/":
    raise ValueError("sandbox arguments")
# Pin the mount source instead of resolving it again in a child. Only the
# candidate is visible. /mnt, home directories and daemon sockets are absent.
tree = os.open(root, os.O_DIRECTORY | os.O_PATH | os.O_NOFOLLOW)
handles = [tree, policy]
mounts = []
if probe or deps != "-":
    if probe:
        deps = "/usr/bin"
    if not probe and (not deps.endswith("/node_modules") or not os.path.isabs(deps) or os.path.realpath(deps) != deps):
        raise ValueError("dependency root")
    packages = os.open(deps, os.O_DIRECTORY | os.O_PATH | os.O_NOFOLLOW)
    if prepare or probe:
        # Only an isolated copy of this trusted launcher can populate the
        # bounded tmpfs. No imports from either read-only input, no shell.
        # The project runs in the inner job with its normal full policy.
        if getattr(sys, "orig_argv", [])[1:5] != ["-I", "-B", "-S", "-c"]:
            raise ValueError("unsupported preparation launcher")
        launch([*isolate, *system, "--ro-bind-fd", str(tree), "/work",
                "--ro-bind-fd", str(packages), "/source/node_modules",
                "--proc", "/proc", "--dev", "/dev", "--size", "134217728", "--tmpfs", "/tmp",
                "--remount-ro", "/", "--chdir", "/", "--clearenv",
                "--setenv", "TEMP", "/tmp", "--setenv", "TMP", "/tmp", "--setenv", "TMPDIR", "/tmp",
                "--", "/usr/bin/python3", "-I", "-B", "-S", "-c", sys.orig_argv[5],
                "/work", millis, "-" if probe else "/source/node_modules",
                "-" if probe else "private:" + image, *command], [tree, packages])
    # A sibling mount lets standard ancestor lookup work without adding a
    # link or mount point to a writer or to the original checkout.
    if image == "-":
        mounts.extend(("--ro-bind-fd", str(packages), "/node_modules"))
        handles.append(packages)
    else:
        image_args(packages, image, private)
        os.close(packages)
    # Vite resolves localhost even when it never opens a socket. Do not
    # expose host configuration or relax seccomp or network namespaces.
    hosts = os.memfd_create("hosts")
    os.write(hosts, b"127.0.0.1 localhost\n::1 localhost\n")
    os.lseek(hosts, 0, os.SEEK_SET)
    mounts.extend(("--ro-bind-data", str(hosts), "/etc/hosts"))
    handles.append(hosts)
args = [
    *isolate, "--disable-userns", "--seccomp", str(policy), *system,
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
launch(args + ["--", *command], handles)
