using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

namespace WispSec
{
    [StructLayout(LayoutKind.Sequential)]
    public struct FILETIME_STRUCT
    {
        public uint dwLowDateTime;
        public uint dwHighDateTime;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct BY_HANDLE_FILE_INFORMATION
    {
        public uint dwFileAttributes;
        public FILETIME_STRUCT ftCreationTime;
        public FILETIME_STRUCT ftLastAccessTime;
        public FILETIME_STRUCT ftLastWriteTime;
        public uint dwVolumeSerialNumber;
        public uint nFileSizeHigh;
        public uint nFileSizeLow;
        public uint nNumberOfLinks;
        public uint nFileIndexHigh;
        public uint nFileIndexLow;
    }

    public static class Native
    {
        public const uint FILE_READ_ATTRIBUTES = 0x0080;
        public const uint READ_CONTROL = 0x00020000;
        public const uint FILE_SHARE_ALL = 0x7;
        public const uint OPEN_EXISTING = 3;
        public const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
        public const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;

        public const int OWNER_SECURITY_INFORMATION = 0x1;
        public const int DACL_SECURITY_INFORMATION = 0x4;
        public const uint SE_FILE_OBJECT = 1;

        public const uint FILE_PERSISTENT_ACLS = 0x00000008;
        public const uint FILE_NAMED_STREAMS = 0x00040000;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateFileW(
            string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes,
            uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetFileInformationByHandle(IntPtr hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern uint GetSecurityInfo(
            IntPtr handle, uint ObjectType, int SecurityInfo,
            out IntPtr ppsidOwner, out IntPtr ppsidGroup, out IntPtr ppDacl, out IntPtr ppSacl,
            out IntPtr ppSecurityDescriptor);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern uint GetSecurityDescriptorLength(IntPtr pSecurityDescriptor);

        [DllImport("kernel32.dll")]
        public static extern IntPtr LocalFree(IntPtr hMem);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetVolumeInformationW(
            string lpRootPathName, StringBuilder lpVolumeNameBuffer, int nVolumeNameSize,
            out uint lpVolumeSerialNumber, out uint lpMaximumComponentLength,
            out uint lpFileSystemFlags, StringBuilder lpFileSystemNameBuffer, int nFileSystemNameSize);
    }

    public sealed class Report
    {
        public bool ok;
        public string reason;
        public bool isDir;
        public bool reparse;
        public string ownerSid;
        public bool daclPresent;
        public bool daclProtected;
        public int aceCount;
        public int nlinks;
        public uint volumeSerial;
        public ulong fileIndex;
        public bool persistentAcls;
        public string aceSummary;
        public string detail;

        public string ToJson()
        {
            StringBuilder sb = new StringBuilder();
            sb.Append("{");
            sb.Append("\"ok\":").Append(ok ? "true" : "false");
            sb.Append(",\"reason\":").Append(Quote(reason));
            sb.Append(",\"isDir\":").Append(isDir ? "true" : "false");
            sb.Append(",\"reparse\":").Append(reparse ? "true" : "false");
            sb.Append(",\"ownerSid\":").Append(Quote(ownerSid));
            sb.Append(",\"daclPresent\":").Append(daclPresent ? "true" : "false");
            sb.Append(",\"daclProtected\":").Append(daclProtected ? "true" : "false");
            sb.Append(",\"aceCount\":").Append(aceCount);
            sb.Append(",\"nlinks\":").Append(nlinks);
            sb.Append(",\"volumeSerial\":").Append(volumeSerial);
            sb.Append(",\"fileIndex\":\"").Append(fileIndex.ToString()).Append("\"");
            sb.Append(",\"persistentAcls\":").Append(persistentAcls ? "true" : "false");
            sb.Append(",\"aceSummary\":").Append(Quote(aceSummary));
            sb.Append(",\"detail\":").Append(Quote(detail));
            sb.Append("}");
            return sb.ToString();
        }

        private static string Quote(string s)
        {
            if (s == null) { return "null"; }
            StringBuilder sb = new StringBuilder("\"");
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20 || c > 0x7e) { sb.Append("\\u").Append(((int)c).ToString("x4")); }
                        else { sb.Append(c); }
                        break;
                }
            }
            sb.Append("\"");
            return sb.ToString();
        }
    }

    public static class Acl
    {
        // Principals whose takeover attempt is explicitly outside the threat model
        // (documented in design section 3.2 / 3.4). Everything else that holds a
        // write-ish right blocks conversion of an existing directory.
        private static readonly HashSet<string> PrivilegedSids = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "S-1-5-18",      // LOCAL SYSTEM
            "S-1-5-32-544",  // BUILTIN\Administrators
            "S-1-3-0",       // CREATOR OWNER
        };

        // Rights that would let another ordinary principal bind or replace
        // children of an existing directory, or rewrite its own security.
        //
        // 0x20 (FILE_EXECUTE / FILE_TRAVERSE) is deliberately NOT included: design
        // 3.2 says ordinary historical read/enumerate rights do not grant future
        // access to private files, and including traverse made every dataDir that
        // inherits "Users: read & execute" fail on first key save.
        private const int Writeish =
            0x00000002  /* FILE_WRITE_DATA / FILE_ADD_FILE */ |
            0x00000004  /* FILE_APPEND_DATA / FILE_ADD_SUBDIRECTORY */ |
            0x00000010  /* FILE_WRITE_EA */ |
            0x00000040  /* FILE_DELETE_CHILD */ |
            0x00000100  /* FILE_WRITE_ATTRIBUTES */ |
            0x00010000  /* DELETE */ |
            0x00040000  /* WRITE_DAC */ |
            0x00080000  /* WRITE_OWNER */;

        // Rights that let another ordinary principal rebind or delete the object
        // ITSELF. Used for ancestors (design 3.2 line 189).
        //
        // Deliberately EXCLUDES FILE_ADD_SUBDIRECTORY / FILE_ADD_FILE (0x4 / 0x2):
        // every Windows volume root grants Authenticated Users 0x4 so users can
        // create their own top-level folders, and that right cannot replace an
        // existing child of C:\ nor detach C:\Users. What matters for us is that
        // nobody can delete, replace, or re-ACL the components leading to our
        // dataDir. Including 0x4 here made every real user fail on first key save.
        private const int Rebind =
            0x00010000  /* DELETE */ |
            0x00000040  /* FILE_DELETE_CHILD */ |
            0x00040000  /* WRITE_DAC */ |
            0x00080000  /* WRITE_OWNER */;

        public static SecurityIdentifier CurrentSid()
        {
            return WindowsIdentity.GetCurrent().User;
        }

        // True when the current process principal is a member of that group.
        // Used only for the documented privileged-owner exception: if the owner is
        // e.g. BUILTIN\Administrators and the current user is one of them, no
        // ordinary principal can rebind the directory, which is exactly the
        // boundary section 3.4 declares out of scope.
        public static bool CurrentIsMemberOf(SecurityIdentifier sid)
        {
            WindowsIdentity id = WindowsIdentity.GetCurrent();
            if (sid.Equals(id.User)) { return true; }
            foreach (IdentityReference group in id.Groups)
            {
                if (group.Equals(sid)) { return true; }
            }
            return false;
        }

        public static bool IsPrivilegedOwner(SecurityIdentifier sid)
        {
            return PrivilegedSids.Contains(sid.Value);
        }

        public static IntPtr Open(string path, bool directory)
        {
            uint flags = Native.FILE_FLAG_OPEN_REPARSE_POINT;
            if (directory) { flags |= Native.FILE_FLAG_BACKUP_SEMANTICS; }
            IntPtr h = Native.CreateFileW(path, Native.FILE_READ_ATTRIBUTES | Native.READ_CONTROL,
                Native.FILE_SHARE_ALL, IntPtr.Zero, Native.OPEN_EXISTING, flags, IntPtr.Zero);
            if (h == IntPtr.Zero || h == new IntPtr(-1))
            {
                throw new InvalidOperationException("CreateFileW:" + Marshal.GetLastWin32Error());
            }
            return h;
        }

        public static bool VolumeHasPersistentAcls(string path)
        {
            string root = System.IO.Path.GetPathRoot(System.IO.Path.GetFullPath(path));
            if (string.IsNullOrEmpty(root)) { return false; }
            uint serial; uint maxComponent; uint flags;
            StringBuilder name = new StringBuilder(260);
            StringBuilder fsName = new StringBuilder(260);
            bool ok = Native.GetVolumeInformationW(root, name, 260, out serial, out maxComponent, out flags, fsName, 260);
            if (!ok) { return false; }
            return (flags & Native.FILE_PERSISTENT_ACLS) != 0;
        }

        public static bool IsReparsePoint(string path)
        {
            System.IO.FileAttributes attrs = System.IO.File.GetAttributes(path);
            return (attrs & System.IO.FileAttributes.ReparsePoint) != 0;
        }

        // Reads owner + DACL from the object itself (never follows a reparse point)
        // and returns the descriptor's binary form.
        public static RawSecurityDescriptor ReadRaw(string path, bool isDirectory, Report report)
        {
            IntPtr handle = Open(path, isDirectory);
            try
            {
                BY_HANDLE_FILE_INFORMATION info;
                if (!Native.GetFileInformationByHandle(handle, out info))
                {
                    report.reason = "STAT_FAILED";
                    return null;
                }
                report.nlinks = (int)info.nNumberOfLinks;
                report.volumeSerial = info.dwVolumeSerialNumber;
                report.fileIndex = ((ulong)info.nFileIndexHigh << 32) | (ulong)info.nFileIndexLow;

                IntPtr ownerPtr; IntPtr groupPtr; IntPtr daclPtr; IntPtr saclPtr; IntPtr sdPtr;
                int mask = Native.OWNER_SECURITY_INFORMATION | Native.DACL_SECURITY_INFORMATION;
                uint rc = Native.GetSecurityInfo(handle, Native.SE_FILE_OBJECT, mask,
                    out ownerPtr, out groupPtr, out daclPtr, out saclPtr, out sdPtr);
                if (rc != 0)
                {
                    report.reason = "GET_SECURITY_INFO_" + rc.ToString();
                    return null;
                }
                try
                {
                    if (ownerPtr == IntPtr.Zero)
                    {
                        report.reason = "OWNER_MISSING";
                        return null;
                    }
                    report.ownerSid = new SecurityIdentifier(ownerPtr).Value;

                    if (daclPtr == IntPtr.Zero)
                    {
                        // A null DACL means "everyone", never an empty set.
                        report.reason = "DACL_NULL";
                        return null;
                    }
                    report.daclPresent = true;

                    uint len = Native.GetSecurityDescriptorLength(sdPtr);
                    if (len == 0 || len > 1048576)
                    {
                        report.reason = "SD_LENGTH";
                        return null;
                    }
                    byte[] bytes = new byte[len];
                    Marshal.Copy(sdPtr, bytes, 0, (int)len);
                    return new RawSecurityDescriptor(bytes, 0);
                }
                finally
                {
                    if (sdPtr != IntPtr.Zero) { Native.LocalFree(sdPtr); }
                }
            }
            finally
            {
                Native.CloseHandle(handle);
            }
        }

        // Strict private check: used for key files, the kernel directory, and any
        // object that already may contain key material.
        //
        // allowPrivilegedOwner: only for directories (never for key files). An owner
        // of SYSTEM/Administrators while the current process is a member of that
        // principal is accepted, because that takeover path is documented as out of
        // scope in section 3.4 and no *ordinary* principal can rebind such a
        // directory. Key files are always prepared with the current SID as owner.
        public static void CheckPrivate(RawSecurityDescriptor sd, Report report, SecurityIdentifier current, bool isDirectory, bool allowPrivilegedOwner)
        {
            // Derive the owner from the descriptor itself: callers routinely pass a
            // fresh Report, and depending on an externally pre-filled ownerSid made
            // every strict check fail with OWNER_MISMATCH.
            if (sd.Owner != null) { report.ownerSid = sd.Owner.Value; }
            report.daclProtected = (sd.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0;
            if (!report.daclProtected)
            {
                report.reason = "DACL_NOT_PROTECTED";
                return;
            }
            if (sd.DiscretionaryAcl == null)
            {
                report.reason = "DACL_MISSING";
                return;
            }
            report.aceCount = sd.DiscretionaryAcl.Count;
            List<string> problems = new List<string>();
            if (report.aceCount != 1)
            {
                problems.Add("ACE_COUNT");
            }
            StringBuilder summary = new StringBuilder();
            for (int i = 0; i < sd.DiscretionaryAcl.Count; i++)
            {
                GenericAce ace = sd.DiscretionaryAcl[i];
                if (summary.Length > 0) { summary.Append(";"); }
                CommonAce ca = ace as CommonAce;
                if (ca == null)
                {
                    problems.Add("ACE_UNKNOWN_TYPE");
                    summary.Append("unknown");
                    continue;
                }
                if (ca.IsInherited) { problems.Add("ACE_INHERITED"); }
                if ((ca.AceFlags & AceFlags.InheritOnly) != 0) { problems.Add("ACE_INHERIT_ONLY"); }
                if ((ca.AceFlags & AceFlags.NoPropagateInherit) != 0) { problems.Add("ACE_NO_PROPAGATE"); }
                if (ca.AceQualifier != AceQualifier.AccessAllowed) { problems.Add("ACE_NOT_ALLOW"); }
                if (ca.SecurityIdentifier == null)
                {
                    problems.Add("ACE_UNRESOLVED_SID");
                    summary.Append("unresolved");
                }
                else
                {
                    summary.Append(ca.SecurityIdentifier.Value);
                    if (!ca.SecurityIdentifier.Equals(current)) { problems.Add("ACE_WRONG_SID"); }
                }
                summary.Append(":").Append(ca.AccessMask.ToString()).Append(":").Append(ca.AceFlags.ToString());
                if (ca.AccessMask != (int)FileSystemRights.FullControl) { problems.Add("ACE_NOT_FULL_CONTROL"); }
                bool hasCi = (ca.AceFlags & AceFlags.ContainerInherit) != 0;
                bool hasOi = (ca.AceFlags & AceFlags.ObjectInherit) != 0;
                if (isDirectory)
                {
                    if (!(hasCi && hasOi)) { problems.Add("ACE_DIR_FLAGS"); }
                }
                else
                {
                    if (hasCi || hasOi) { problems.Add("ACE_FILE_FLAGS"); }
                }
            }
            report.aceSummary = summary.ToString();
            if (!isDirectory && report.nlinks != 1) { problems.Add("NLINKS"); }

            // Owner: exactly the current SID, or (directories only) a privileged
            // principal the current process belongs to and which no ordinary
            // principal can impersonate.
            bool ownerOk = false;
            if (report.ownerSid != null && current.Value == report.ownerSid)
            {
                ownerOk = true;
            }
            else if (allowPrivilegedOwner && report.ownerSid != null)
            {
                SecurityIdentifier ownerSid = new SecurityIdentifier(report.ownerSid);
                if (PrivilegedSids.Contains(ownerSid.Value) && CurrentIsMemberOf(ownerSid))
                {
                    ownerOk = true;
                }
            }
            if (!ownerOk) { problems.Add("OWNER_MISMATCH"); }

            if (problems.Count > 0)
            {
                report.reason = string.Join(",", Dedupe(problems));
                return;
            }
            report.ok = true;
            report.reason = null;
        }

        // Conversion precondition: current user owns it and no non-privileged
        // principal holds any write-ish right that could bind or replace children.
        public static void CheckConvertible(RawSecurityDescriptor sd, Report report, SecurityIdentifier current)
        {
            report.daclProtected = (sd.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0;
            if (sd.DiscretionaryAcl == null)
            {
                report.reason = "DACL_NULL";
                return;
            }
            report.aceCount = sd.DiscretionaryAcl.Count;
            List<string> problems = new List<string>();
            for (int i = 0; i < sd.DiscretionaryAcl.Count; i++)
            {
                GenericAce ace = sd.DiscretionaryAcl[i];
                CommonAce ca = ace as CommonAce;
                if (ca == null)
                {
                    problems.Add("ACE_UNKNOWN_TYPE");
                    continue;
                }
                if (ca.AceQualifier != AceQualifier.AccessAllowed) { continue; }
                if (ca.SecurityIdentifier == null)
                {
                    problems.Add("ACE_UNRESOLVED_SID");
                    continue;
                }
                if (ca.SecurityIdentifier.Equals(current)) { continue; }
                if (PrivilegedSids.Contains(ca.SecurityIdentifier.Value)) { continue; }
                if ((ca.AccessMask & Writeish) != 0) { problems.Add("ACE_FOREIGN_WRITE:" + ca.SecurityIdentifier.Value); }
            }
            if (problems.Count > 0)
            {
                report.reason = string.Join(",", Dedupe(problems));
                return;
            }
            report.ok = true;
            report.reason = null;
        }

        // Ancestor check: read-only, never modifies ACLs (design 3.2 line 189).
        //
        // For every component strictly above our dataDir we only verify that no
        // ordinary principal can rebind or delete it: DELETE_CHILD on a directory,
        // DELETE, WRITE_DAC, WRITE_OWNER. Broad read rights are fine (that is
        // exactly what "read/enumerate does not grant future file access" means).
        public static void CheckAncestor(RawSecurityDescriptor sd, Report report, SecurityIdentifier current)
        {
            report.daclProtected = (sd.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0;
            if (sd.DiscretionaryAcl == null)
            {
                report.reason = "DACL_NULL";
                return;
            }
            report.aceCount = sd.DiscretionaryAcl.Count;
            List<string> problems = new List<string>();
            for (int i = 0; i < sd.DiscretionaryAcl.Count; i++)
            {
                GenericAce ace = sd.DiscretionaryAcl[i];
                CommonAce ca = ace as CommonAce;
                if (ca == null)
                {
                    problems.Add("ACE_UNKNOWN_TYPE");
                    continue;
                }
                if (ca.AceQualifier != AceQualifier.AccessAllowed) { continue; }
                if (ca.SecurityIdentifier == null)
                {
                    problems.Add("ACE_UNRESOLVED_SID");
                    continue;
                }
                // An InheritOnly ACE does NOT grant any right on this object; it only
                // propagates to children. Counting it here would reject every Windows
                // volume root (which grants Authenticated Users inherit-only access).
                if ((ca.AceFlags & AceFlags.InheritOnly) != 0) { continue; }
                if (ca.SecurityIdentifier.Equals(current)) { continue; }
                if (PrivilegedSids.Contains(ca.SecurityIdentifier.Value)) { continue; }
                if ((ca.AccessMask & Rebind) != 0) { problems.Add("ANCESTOR_REBIND:" + ca.SecurityIdentifier.Value); }
            }
            if (problems.Count > 0)
            {
                report.reason = string.Join(",", Dedupe(problems));
                return;
            }
            report.ok = true;
            report.reason = null;
        }

        // Config files (providers.json) are the commit authority for which endpoint
        // and which secretRef get used, so they must not be writable by ordinary
        // principals (design 3.2 line 191). They do NOT need to be private: they
        // contain no key material. What we reject:
        //   - an owner that is neither us nor a privileged principal we belong to
        //   - any non-privileged Allow ACE carrying write-ish rights
        // We do NOT require a protected DACL or FullControl here, so an ordinary
        // user-writable-by-nobody file in a shared-but-safe directory still passes.
        public static void CheckConfigWritable(RawSecurityDescriptor sd, Report report, SecurityIdentifier current, string ownerSid)
        {
            report.daclProtected = (sd.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0;
            if (sd.DiscretionaryAcl == null)
            {
                // A null DACL on a config file means "everyone may write it".
                report.reason = "DACL_NULL";
                return;
            }
            report.aceCount = sd.DiscretionaryAcl.Count;
            List<string> problems = new List<string>();

            bool ownerOk = false;
            if (ownerSid != null && current.Value == ownerSid) { ownerOk = true; }
            else if (ownerSid != null)
            {
                SecurityIdentifier os = new SecurityIdentifier(ownerSid);
                if (PrivilegedSids.Contains(os.Value) && CurrentIsMemberOf(os)) { ownerOk = true; }
            }
            if (!ownerOk) { problems.Add("OWNER_MISMATCH"); }

            for (int i = 0; i < sd.DiscretionaryAcl.Count; i++)
            {
                GenericAce ace = sd.DiscretionaryAcl[i];
                CommonAce ca = ace as CommonAce;
                if (ca == null) { problems.Add("ACE_UNKNOWN_TYPE"); continue; }
                if (ca.AceQualifier != AceQualifier.AccessAllowed) { continue; }
                if (ca.SecurityIdentifier == null) { problems.Add("ACE_UNRESOLVED_SID"); continue; }
                if (ca.SecurityIdentifier.Equals(current)) { continue; }
                if (PrivilegedSids.Contains(ca.SecurityIdentifier.Value)) { continue; }
                if ((ca.AccessMask & Writeish) != 0) { problems.Add("CONFIG_WRITABLE:" + ca.SecurityIdentifier.Value); }
            }
            if (problems.Count > 0)
            {
                report.reason = string.Join(",", Dedupe(problems));
                return;
            }
            report.ok = true;
            report.reason = null;
        }

        private static List<string> Dedupe(List<string> items)
        {
            List<string> outList = new List<string>();
            foreach (string item in items) { if (!outList.Contains(item)) { outList.Add(item); } }
            return outList;
        }

        public static void ApplyPrivate(string path, bool isDirectory, SecurityIdentifier current)
        {
            FileSystemRights rights = FileSystemRights.FullControl;
            InheritanceFlags inherit;
            if (isDirectory)
            {
                inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
                DirectorySecurity dsec = new DirectorySecurity();
                dsec.SetOwner(current);
                dsec.SetAccessRuleProtection(true, false);
                dsec.AddAccessRule(new FileSystemAccessRule(current, rights, inherit, PropagationFlags.None, AccessControlType.Allow));
                System.IO.DirectoryInfo di = new System.IO.DirectoryInfo(path);
                di.SetAccessControl(dsec);
            }
            else
            {
                inherit = InheritanceFlags.None;
                FileSecurity fsec = new FileSecurity();
                fsec.SetOwner(current);
                fsec.SetAccessRuleProtection(true, false);
                fsec.AddAccessRule(new FileSystemAccessRule(current, rights, inherit, PropagationFlags.None, AccessControlType.Allow));
                System.IO.FileInfo fi = new System.IO.FileInfo(path);
                fi.SetAccessControl(fsec);
            }
        }
    }
}
