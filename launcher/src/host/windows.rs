use anyhow::{Result, ensure};
use std::{
    fs, io,
    os::windows::{ffi::OsStrExt, fs::MetadataExt, process::CommandExt},
    path::Path,
    process::Command,
    ptr::null_mut,
};
use windows_sys::Win32::{
    Foundation::*,
    Security::{Authorization::*, *},
    Storage::FileSystem::*,
    System::{SystemServices::IO_REPARSE_TAG_AF_UNIX, Threading::*},
};

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain([0]).collect()
}

pub fn reparse(info: &fs::Metadata) -> bool {
    info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

pub fn is_socket(path: &Path) -> Result<bool> {
    let mut data = WIN32_FIND_DATAW::default();
    // The AF_UNIX tag distinguishes QEMU's socket from links and junctions.
    unsafe {
        let search = FindFirstFileW(wide(path).as_ptr(), &mut data);
        if search == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error().into());
        }
        FindClose(search);
    }
    Ok(data.dwReserved0 == IO_REPARSE_TAG_AF_UNIX)
}

pub fn protect(path: &Path) -> Result<()> {
    // Keep both SIDs alive until the inherited ACL has been constructed.
    let mut user = [0usize; 64];
    let mut system = [0usize; 32];
    let mut size = size_of_val(&system) as u32;
    let mut token = null_mut();
    let mut acl = null_mut();
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error().into());
        }
        let ok = GetTokenInformation(
            token,
            TokenUser,
            user.as_mut_ptr().cast(),
            size_of_val(&user) as u32,
            &mut 0,
        );
        let err = io::Error::last_os_error();
        CloseHandle(token);
        if ok == 0 {
            return Err(err.into());
        }
        if CreateWellKnownSid(
            WinLocalSystemSid,
            null_mut(),
            system.as_mut_ptr().cast(),
            &mut size,
        ) == 0
        {
            return Err(io::Error::last_os_error().into());
        }
        let sid = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        let entries = [sid, system.as_mut_ptr().cast()].map(|id| EXPLICIT_ACCESS_W {
            grfAccessPermissions: FILE_ALL_ACCESS,
            grfAccessMode: SET_ACCESS,
            grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
            Trustee: TRUSTEE_W {
                TrusteeForm: TRUSTEE_IS_SID,
                ptstrName: id.cast(),
                ..Default::default()
            },
        });
        let err = SetEntriesInAclW(2, entries.as_ptr(), null_mut(), &mut acl);
        if err != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(err as i32).into());
        }
        let err = SetNamedSecurityInfoW(
            wide(path).as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            acl,
            null_mut(),
        );
        LocalFree(acl.cast());
        if err != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(err as i32).into());
        }
    }
    Ok(())
}

pub fn alive(pid: i32) -> Result<bool> {
    unsafe {
        let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid as u32);
        if process.is_null() {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
                return Ok(false);
            }
            return Err(err.into());
        }
        let status = WaitForSingleObject(process, 0);
        CloseHandle(process);
        ensure!(
            matches!(status, WAIT_TIMEOUT | WAIT_OBJECT_0),
            "unconfirmed VM process state"
        );
        Ok(status == WAIT_TIMEOUT)
    }
}

pub fn detach(cmd: &mut Command) {
    cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
}
