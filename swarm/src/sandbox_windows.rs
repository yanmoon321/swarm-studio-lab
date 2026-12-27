//! Dedicated short-lived launcher. Every invocation gets a unique LPAC SID.
//! Windows automatically tears down the job if the outer runner is cancelled.
use std::{
    env,
    ffi::OsStr,
    io::{self, Error, Result},
    mem::{size_of, size_of_val, zeroed},
    os::windows::{
        ffi::OsStrExt,
        fs::MetadataExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
};
use uuid::Uuid;
use windows_sys::Win32::{
    Foundation::*,
    Security::{Authorization::*, Isolation::DeriveAppContainerSidFromAppContainerName, *},
    Storage::FileSystem::{
        CreateDirectoryW, FindCloseChangeNotification, FindFirstChangeNotificationW, GetFileType,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_TYPE_PIPE,
    },
    System::{
        Console::*,
        JobObjects::*,
        SystemServices::{JOB_OBJECT_UILIMIT_ALL, SECURITY_MANDATORY_LOW_RID, SE_GROUP_ENABLED},
        Threading::*,
        WindowsProgramming::*,
    },
};

fn invalid() -> Error {
    Error::new(
        io::ErrorKind::PermissionDenied,
        "invalid isolation boundary",
    )
}
fn check(success: i32) -> Result<()> {
    if success == 0 {
        Err(Error::last_os_error())
    } else {
        Ok(())
    }
}
fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain([0]).collect()
}
fn dir(root: &Path) -> Result<()> {
    let info = root.symlink_metadata()?;
    if !root.is_absolute()
        || !info.is_dir()
        || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return Err(invalid());
    }
    Ok(())
}
struct Package(PSID);
impl Drop for Package {
    fn drop(&mut self) {
        unsafe {
            FreeSid(self.0);
        }
    }
}
impl Package {
    fn new(id: Uuid) -> Result<Self> {
        let mut sid = null_mut();
        let name = wide(format!("swarm.studio.{}", id.simple()));
        if unsafe { DeriveAppContainerSidFromAppContainerName(name.as_ptr(), &mut sid) } < 0
            || sid.is_null()
        {
            return Err(invalid());
        }
        Ok(Self(sid))
    }
}
fn sddl(sid: PSID) -> Result<String> {
    let mut value = null_mut();
    unsafe {
        check(ConvertSidToStringSidW(sid, &mut value))?;
        let mut n = 0;
        while *value.add(n) != 0 {
            n += 1
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(value, n));
        LocalFree(value.cast());
        Ok(s)
    }
}

// Set ACLs at creation. Nothing is ever granted on a host source tree,
// the installed interpreter or the contents of the user's package store.
fn create(path: &Path, owner: &str, write: bool) -> Result<()> {
    let access = if write { "0x1301bf" } else { "GRGX" };
    let label = if write { "S:(ML;OICI;NW;;;LW)" } else { "" };
    let acl = wide(format!(
        "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;OW)(A;OICI;{access};;;{owner}){label}"
    ));
    unsafe {
        let mut ptr = null_mut();
        check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            acl.as_ptr(),
            SDDL_REVISION_1,
            &mut ptr,
            null_mut(),
        ))?;
        let attr = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: ptr,
            bInheritHandle: 0,
        };
        let r = check(CreateDirectoryW(wide(path).as_ptr(), &attr));
        LocalFree(ptr);
        r
    }
}
fn prepare(parent: &Path, kind: &str, review: Option<&Path>) -> Result<()> {
    dir(parent)?;
    if parent.read_dir()?.next().is_some() {
        return Err(invalid());
    }
    let id = Uuid::new_v4();
    let root = parent.join(id.simple().to_string());
    if kind != "init" {
        let scope = match kind {
            "image" => Sids::image(id)?,
            "deps" => Sids::dependencies(id)?,
            _ => return Err(invalid()),
        };
        let reader = sddl(unsafe { *scope.0 })?;
        create(&root, &reader, false)?;
        println!("{}", id.simple());
        return Ok(());
    }
    let owner = sddl(Package::new(id)?.0)?;
    create(&root, &owner, false)?;
    create(&root.join("temp"), &owner, true)?;
    std::fs::create_dir_all(
        root.join("temp/Packages")
            .join(format!("swarm.studio.{}", id.simple()))
            .join("AC/Temp"),
    )?;
    if let Some(folder) = review {
        dir(folder)?;
        // Protected DACL: this invocation's source does not inherit the
        // sibling node_modules grant, even during creation or cleanup.
        create(&folder.join(id.simple().to_string()), &owner, false)?;
    }
    println!("{}", id.simple());
    Ok(())
}

// Attribute table and token buffers need pointer alignment.
struct Attributes(Vec<usize>);
impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.0.as_mut_ptr().cast()) }
    }
}
impl Attributes {
    fn new(n: u32) -> Result<Self> {
        let mut size = 0usize;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), n, 0, &mut size);
            if size == 0 || size > 65536 {
                return Err(invalid());
            }
            let mut bytes = vec![0usize; size.div_ceil(size_of::<usize>())];
            check(InitializeProcThreadAttributeList(
                bytes.as_mut_ptr().cast(),
                n,
                0,
                &mut size,
            ))?;
            Ok(Self(bytes))
        }
    }
    // The caller keeps values alive through CreateProcess.
    unsafe fn add<T>(&mut self, key: u32, value: &T) -> Result<()> {
        check(UpdateProcThreadAttribute(
            self.0.as_mut_ptr().cast(),
            0,
            key as usize,
            std::ptr::from_ref(value).cast(),
            size_of_val(value),
            null_mut(),
            null(),
        ))
    }
}
fn job() -> Result<OwnedHandle> {
    unsafe {
        let job = CreateJobObjectW(null(), null());
        if job.is_null() {
            return Err(Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(job);
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_ACTIVE_PROCESS
            | JOB_OBJECT_LIMIT_JOB_MEMORY
            | JOB_OBJECT_LIMIT_PROCESS_MEMORY
            | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
        info.BasicLimitInformation.ActiveProcessLimit = 24;
        info.ProcessMemoryLimit = 1024 * 1024 * 1024;
        info.JobMemoryLimit = 2 * 1024 * 1024 * 1024;
        check(SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&info).cast(),
            size_of_val(&info) as u32,
        ))?;
        let ui = JOBOBJECT_BASIC_UI_RESTRICTIONS {
            UIRestrictionsClass: JOB_OBJECT_UILIMIT_ALL,
        };
        check(SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectBasicUIRestrictions,
            std::ptr::from_ref(&ui).cast(),
            size_of_val(&ui) as u32,
        ))?;
        Ok(job)
    }
}

// Check effective LPAC access. Some hosts reject introspection class 46.
// Both descriptors grant the normal user read through Everyone. The
// restricted token must still require this package, not ALL APP PACKAGES.
fn can_read(token: HANDLE, sid: &str) -> Result<bool> {
    let acl = wide(format!("O:SYG:SYD:(A;;0x1;;;WD)(A;;0x1;;;{sid})"));
    unsafe {
        let mut ptr = null_mut();
        check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            acl.as_ptr(),
            SDDL_REVISION_1,
            &mut ptr,
            null_mut(),
        ))?;
        let mut privileges = [0usize; 128];
        let mut size = size_of_val(&privileges) as u32;
        let mut allowed = 0;
        let mut granted = 0;
        let map = GENERIC_MAPPING {
            GenericRead: 1,
            GenericWrite: 2,
            GenericExecute: 4,
            GenericAll: 7,
        };
        let result = check(AccessCheck(
            ptr,
            token,
            1,
            &map,
            privileges.as_mut_ptr().cast(),
            &mut size,
            &mut granted,
            &mut allowed,
        ));
        LocalFree(ptr);
        result?;
        Ok(allowed != 0 && granted & 1 == 1)
    }
}

// LPAC needs registryRead to load the system Winsock catalogue even for
// offline languages. No networking, loopback, enterprise, COM or file grants.
struct Sids(*mut PSID, u32);
impl Drop for Sids {
    fn drop(&mut self) {
        if self.0.is_null() {
            return;
        }
        unsafe {
            for i in 0..self.1 {
                LocalFree(*self.0.add(i as usize));
            }
            LocalFree(self.0.cast());
        }
    }
}
impl Sids {
    // A random, per-host, read-only image grant never authorizes any
    // workspace, dependency directory, other sandbox or machine runtime.
    fn image(id: Uuid) -> Result<Self> {
        Self::derive(&format!("SwarmStudioImage.{}", id.simple()))
    }
    // Separate from the runtime grant. Only one review's explicitly
    // authorized Node commands can read this disposable projection.
    fn dependencies(id: Uuid) -> Result<Self> {
        Self::derive(&format!("SwarmStudioDependencies.{}", id.simple()))
    }
    fn derive(name: &str) -> Result<Self> {
        unsafe {
            let mut groups = Self(null_mut(), 0);
            let mut caps = Self(null_mut(), 0);
            check(DeriveCapabilitySidsFromName(
                wide(name).as_ptr(),
                &mut groups.0,
                &mut groups.1,
                &mut caps.0,
                &mut caps.1,
            ))?;
            if caps.1 != 1 || caps.0.is_null() || (*caps.0).is_null() || IsValidSid(*caps.0) == 0 {
                return Err(invalid());
            }
            Ok(caps)
        }
    }
}

fn verify(
    process: HANDLE,
    job: HANDLE,
    registry: PSID,
    image: PSID,
    dependencies: Option<PSID>,
    package: &Package,
) -> Result<()> {
    unsafe {
        let mut member = 0;
        check(IsProcessInJob(process, job, &mut member))?;
        if member == 0 {
            return Err(invalid());
        }
        let mut raw = null_mut();
        check(OpenProcessToken(
            process,
            TOKEN_QUERY | TOKEN_DUPLICATE,
            &mut raw,
        ))?;
        let token = OwnedHandle::from_raw_handle(raw);
        let mut copy = null_mut();
        check(DuplicateToken(
            token.as_raw_handle(),
            SecurityIdentification,
            &mut copy,
        ))?;
        let copy = OwnedHandle::from_raw_handle(copy);
        if can_read(copy.as_raw_handle(), "S-1-15-2-1")?
            || !can_read(copy.as_raw_handle(), &sddl(package.0)?)?
        {
            return Err(invalid());
        }
        for kind in [
            TokenIsAppContainer,
            TokenCapabilities,
            TokenAppContainerSid,
            TokenIntegrityLevel,
        ] {
            let mut data = [0usize; 128];
            let mut used = 0;
            check(GetTokenInformation(
                token.as_raw_handle(),
                kind,
                data.as_mut_ptr().cast(),
                size_of_val(&data) as u32,
                &mut used,
            ))?;
            let p = data.as_ptr();
            if used < 4 {
                return Err(invalid());
            }
            if kind == TokenAppContainerSid {
                if used < size_of::<TOKEN_APPCONTAINER_INFORMATION>() as u32 {
                    return Err(invalid());
                }
                let sid = (*p.cast::<TOKEN_APPCONTAINER_INFORMATION>()).TokenAppContainer;
                if sid.is_null() || EqualSid(sid, package.0) == 0 {
                    return Err(invalid());
                }
            } else if kind == TokenIntegrityLevel {
                if used < size_of::<TOKEN_MANDATORY_LABEL>() as u32 {
                    return Err(invalid());
                }
                let label = (*p.cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
                if label.is_null() || IsValidSid(label) == 0 {
                    return Err(invalid());
                }
                let count = *GetSidSubAuthorityCount(label);
                if count == 0
                    || *GetSidSubAuthority(label, u32::from(count - 1))
                        > SECURITY_MANDATORY_LOW_RID as u32
                {
                    return Err(invalid());
                }
            } else if kind == TokenCapabilities {
                let offset = std::mem::offset_of!(TOKEN_GROUPS, Groups);
                let count = if dependencies.is_some() { 3 } else { 2 };
                if (used as usize) < (offset + count * size_of::<SID_AND_ATTRIBUTES>())
                    || *p.cast::<u32>() as usize != count
                {
                    return Err(invalid());
                }
                let groups = std::slice::from_raw_parts(
                    p.cast::<u8>().add(offset).cast::<SID_AND_ATTRIBUTES>(),
                    count,
                );
                for expected in [registry, image].into_iter().chain(dependencies) {
                    if !groups.iter().any(|g| {
                        !g.Sid.is_null()
                            && EqualSid(expected, g.Sid) != 0
                            && (g.Attributes & SE_GROUP_ENABLED as u32) != 0
                    }) {
                        return Err(invalid());
                    }
                }
            } else if *p.cast::<u32>() != 1 {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

// Quoted CRT argv, even for an empty string or a path ending in a slash.
// No cmd.exe, file association, project bin, PATH resolution or shell.
fn quote(text: &str) -> String {
    let mut value = String::from("\"");
    let mut slashes = 0;
    for ch in text.chars() {
        if ch == '\\' {
            slashes += 1;
            continue;
        }
        value.push_str(&"\\".repeat(if ch == '"' { slashes * 2 + 1 } else { slashes }));
        value.push(ch);
        slashes = 0;
    }
    value.push_str(&"\\".repeat(slashes * 2));
    value.push('"');
    value
}

// Like Chromium sandbox/win/src/app_container_base.cc, bind the OS
// identity without creating a package profile under the user's account.
// These two exports are not a stable Win32 API. Missing either disables
// this backend. Only bind the new package identity while Windows creates the suspended
// process. No AppData/Packages profile or privileges are requested.
type Unregister = unsafe extern "system" fn(PSID) -> i32;
type Register = unsafe extern "system" fn(PSID, *const u16, *const u16) -> i32;
struct Lease<'a>(&'a Package, Option<Unregister>);
impl Drop for Lease<'_> {
    fn drop(&mut self) {
        let _ = self.close();
    }
}
impl<'a> Lease<'a> {
    fn acquire(id: Uuid, pkg: &'a Package) -> Result<Self> {
        use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
        let name = wide(format!("swarm.studio.{}", id.simple()));
        unsafe {
            let module = GetModuleHandleW(wide("kernelbase.dll").as_ptr());
            if module.is_null() {
                return Err(invalid());
            }
            let off: Unregister = std::mem::transmute(
                GetProcAddress(module, c"AppContainerUnregisterSid".as_ptr().cast())
                    .ok_or_else(invalid)?,
            );
            let on: Register = std::mem::transmute(
                GetProcAddress(module, c"AppContainerRegisterSid".as_ptr().cast())
                    .ok_or_else(invalid)?,
            );
            let status = on(pkg.0, name.as_ptr(), name.as_ptr());
            if status != 0 {
                return Err(Error::from_raw_os_error(status & 0xffff));
            }
            Ok(Self(pkg, Some(off)))
        }
    }
    fn close(&mut self) -> Result<()> {
        if let Some(f) = self.1 {
            let result = unsafe { f(self.0 .0) };
            if result != 0 {
                return Err(Error::from_raw_os_error(result & 0xffff));
            }
            self.1 = None
        }
        Ok(())
    }
}

// Cancellation can only revoke a check. This directory is read-only to
// the guest. A non-recursive watch excludes harmless scratch file writes.
struct Cancellation(HANDLE);
impl Cancellation {
    fn watch(root: &Path) -> Result<Self> {
        let handle = unsafe {
            FindFirstChangeNotificationW(wide(root).as_ptr(), 0, FILE_NOTIFY_CHANGE_FILE_NAME)
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(Error::last_os_error());
        }
        let guard = Self(handle);
        if root.join("cancel").try_exists()? {
            return Err(invalid());
        }
        Ok(guard)
    }
}
impl Drop for Cancellation {
    fn drop(&mut self) {
        unsafe {
            FindCloseChangeNotification(self.0);
        }
    }
}

fn run(
    root: &Path,
    image: &Path,
    dependencies: Option<&Path>,
    parent: u32,
    timeout: u32,
    runtime: &str,
    args: &[String],
) -> Result<i32> {
    dir(root)?;
    dir(image)?;
    dir(&root.join("temp"))?;
    let id = Uuid::parse_str(
        root.file_name()
            .and_then(OsStr::to_str)
            .ok_or_else(invalid)?,
    )
    .map_err(|_| invalid())?;
    let package = Package::new(id)?;
    if timeout == 0 || timeout > 86400000 || !matches!(runtime, "python" | "node") {
        return Err(invalid());
    }
    let image_id = Uuid::parse_str(
        image
            .file_name()
            .and_then(OsStr::to_str)
            .ok_or_else(invalid)?,
    )
    .map_err(|_| invalid())?;
    let bin = image.join("bin");
    let (work, deps) = match dependencies {
        Some(folder) => {
            if runtime != "node" {
                return Err(invalid());
            }
            dir(folder)?;
            dir(&folder.join("node_modules"))?;
            let work = folder.join(id.simple().to_string());
            if folder.read_dir()?.count() != 2 {
                return Err(invalid());
            }
            let name = folder
                .file_name()
                .and_then(OsStr::to_str)
                .ok_or_else(invalid)?;
            let grant = Sids::dependencies(Uuid::parse_str(name).map_err(|_| invalid())?)?;
            (work, Some(grant))
        }
        None => (root.join("work"), None),
    };
    dir(&work)?;
    dir(&bin)?;
    let exe = bin.join(format!("{runtime}.exe"));
    let info = exe.symlink_metadata()?;
    if !info.is_file() || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(invalid());
    }
    let line = std::iter::once(exe.to_str().ok_or_else(invalid)?)
        .chain(args.iter().map(String::as_str))
        .map(quote)
        .collect::<Vec<_>>()
        .join(" ");
    let mut line = wide(line);
    if line.len() > 32767 {
        return Err(invalid());
    }
    let sys = env::var("SystemRoot").map_err(|_| invalid())?;
    let temp = root.join("temp");
    let env=wide(format!("APPDATA={}\0LOCALAPPDATA={}\0PATH={}\0SystemRoot={sys}\0TEMP={}\0TMP={}\0TMPDIR={}\0USERPROFILE={}\0windir={sys}\0",
        temp.display(),temp.display(),bin.display(),temp.display(),temp.display(),temp.display(),temp.display()));
    let cancel = Cancellation::watch(root)?;
    let job = job()?;
    unsafe {
        let parent = OpenProcess(PROCESS_SYNCHRONIZE, 0, parent);
        if parent.is_null() {
            return Err(Error::last_os_error());
        }
        let parent = OwnedHandle::from_raw_handle(parent);
        let handles = [
            GetStdHandle(STD_INPUT_HANDLE),
            GetStdHandle(STD_OUTPUT_HANDLE),
            GetStdHandle(STD_ERROR_HANDLE),
        ];
        for h in handles {
            if GetFileType(h) != FILE_TYPE_PIPE {
                return Err(invalid());
            }
            check(SetHandleInformation(
                h,
                HANDLE_FLAG_INHERIT,
                HANDLE_FLAG_INHERIT,
            ))?;
        }
        let list = [job.as_raw_handle()];
        let registry = Sids::derive("registryRead")?;
        let image = Sids::image(image_id)?;
        let mut cap: Vec<_> = [*registry.0, *image.0]
            .into_iter()
            .chain(deps.as_ref().map(|d| *d.0))
            .map(|sid| SID_AND_ATTRIBUTES {
                Sid: sid,
                Attributes: SE_GROUP_ENABLED as u32,
            })
            .collect();
        let caps = SECURITY_CAPABILITIES {
            AppContainerSid: package.0,
            Capabilities: cap.as_mut_ptr(),
            CapabilityCount: cap.len() as u32,
            Reserved: 0,
        };
        let opt = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
        let mut attrs = Attributes::new(4)?;
        attrs.add(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &caps)?;
        attrs.add(PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY, &opt)?;
        attrs.add(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
        attrs.add(PROC_THREAD_ATTRIBUTE_JOB_LIST, &list)?;
        let mut si: STARTUPINFOEXW = zeroed();
        si.StartupInfo.cb = size_of_val(&si) as u32;
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = handles[0];
        si.StartupInfo.hStdOutput = handles[1];
        si.StartupInfo.hStdError = handles[2];
        si.lpAttributeList = attrs.0.as_mut_ptr().cast();
        let mut child = zeroed();
        // Attribute values refer to locals that outlive the attribute list.
        // The process is part of the kill-on-close job from creation. Its
        // first instruction runs only after deregistration and verification.
        let mut lease = Lease::acquire(id, &package)?;
        check(CreateProcessW(
            wide(&exe).as_ptr(),
            line.as_mut_ptr(),
            null(),
            null(),
            1,
            CREATE_SUSPENDED
                | CREATE_NO_WINDOW
                | EXTENDED_STARTUPINFO_PRESENT
                | CREATE_UNICODE_ENVIRONMENT,
            env.as_ptr().cast(),
            wide(work).as_ptr(),
            &si.StartupInfo,
            &mut child,
        ))?;
        let process = OwnedHandle::from_raw_handle(child.hProcess);
        let thread = OwnedHandle::from_raw_handle(child.hThread);
        lease.close()?;
        verify(
            process.as_raw_handle(),
            job.as_raw_handle(),
            *registry.0,
            *image.0,
            deps.as_ref().map(|d| *d.0),
            &package,
        )?;
        if WaitForSingleObject(cancel.0, 0) != WAIT_TIMEOUT
            || WaitForSingleObject(parent.as_raw_handle(), 0) != WAIT_TIMEOUT
        {
            return Err(invalid());
        }
        if ResumeThread(thread.as_raw_handle()) == u32::MAX {
            return Err(Error::last_os_error());
        }
        let wait = [process.as_raw_handle(), parent.as_raw_handle(), cancel.0];
        let status = match WaitForMultipleObjects(3, wait.as_ptr(), 0, timeout) {
            WAIT_OBJECT_0 => {
                let mut exit = 0;
                check(GetExitCodeProcess(process.as_raw_handle(), &mut exit))?;
                Ok(exit as i32)
            }
            WAIT_TIMEOUT => Ok(124),
            r if r == WAIT_OBJECT_0 + 1 || r == WAIT_OBJECT_0 + 2 => Ok(125),
            _ => Err(Error::last_os_error()),
        };
        // Do not release the staging directory while an image or pipe is
        // still held by this job. Job teardown is otherwise asynchronous.
        check(TerminateJobObject(job.as_raw_handle(), 124))?;
        for _ in 0..150 {
            let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = zeroed();
            check(QueryInformationJobObject(
                job.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                std::ptr::from_mut(&mut info).cast(),
                size_of_val(&info) as u32,
                null_mut(),
            ))?;
            if info.ActiveProcesses == 0 {
                return status;
            }
            std::thread::sleep(std::time::Duration::from_millis(10))
        }
        Err(invalid())
    }
}

pub fn launch() -> Result<i32> {
    let a: Vec<_> = env::args().skip(2).collect();
    match &a[..] {
        [op, parent] if matches!(op.as_str(), "init" | "image" | "deps") => {
            prepare(&PathBuf::from(parent), op, None)?;
            Ok(0)
        }
        [op, parent, folder] if op == "init" => {
            prepare(Path::new(parent), op, Some(Path::new(folder)))?;
            Ok(0)
        }
        [op, root, image, parent, timeout, runtime, args @ ..]
            if op == "run" || op == "run-deps" =>
        {
            let (deps, args) = match (op.as_str(), args) {
                ("run", _) => (None, args),
                ("run-deps", [folder, rest @ ..]) => (Some(Path::new(folder)), rest),
                _ => return Err(invalid()),
            };
            run(
                Path::new(root),
                Path::new(image),
                deps,
                parent.parse().map_err(|_| invalid())?,
                timeout.parse().map_err(|_| invalid())?,
                runtime,
                args,
            )
        }
        _ => Err(invalid()),
    }
}
