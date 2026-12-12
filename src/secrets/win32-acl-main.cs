// wisp kernel - restricted secret storage, Windows ACL helper (design.md section 3)
//
// This file is the standalone-EXE entry point. It is compiled together with
// win32-acl-core.cs.inc into dist/secrets/wisp-acl-helper.exe.
//
// WHY THIS EXISTS
// ---------------
// The original helper (permissions-win32.ps1) inlines the same C# core with
// Add-Type -TypeDefinition. Every single invocation therefore starts
// powershell.exe AND runs csc.exe to compile ~580 lines of P/Invoke code into
// a throwaway DLL. Measured cost: ~590ms per call.
//
// Pre-compiling the identical core into an EXE drops that to ~157ms, and a
// resident --server mode drops subsequent calls to a few ms.
//
// WHY THE CORE IS SPLIT OUT RATHER THAN REWRITTEN
// -----------------------------------------------
// The core contains ALL of the security decisions (protected DACL, reparse
// point rejection, hasSecrets refusal to widen, FILE_PERSISTENT_ACLS,
// object identity). Re-typing it would invite silent security regressions.
//
// So: win32-acl-core.cs.inc is extracted VERBATIM from the .ps1 and compiled
// in unchanged. tests/provider-acl-helper-equivalence.mjs (P6) additionally
// asserts the .inc is byte-identical to the block still living in the .ps1,
// so the two can never drift apart unnoticed.
//
// Only the dispatch logic (which the .ps1 wrote in PowerShell) is new here.
// It is a line-by-line transcription; every branch and every error-code
// prefix is preserved.
//
// Output contract is unchanged: exactly one JSON line on stdout, ok=false
// for anything that cannot be proven (fail-closed). No secret material is
// ever accepted or echoed.

// NOTE: no `using` directives here.
//
// This file is concatenated after win32-acl-core.cs.inc, which already carries
// its own usings and declares `namespace WispSec`. A second using block would
// land after those type declarations and fail to compile (CS1529).
//
// Core's usings are: System, System.Collections.Generic,
// System.Runtime.InteropServices, System.Security.AccessControl,
// System.Security.Principal, System.Text.
// Everything used below but absent from that list is written fully qualified.

    // NOTE: this file is spliced INSIDE win32-acl-core.cs.inc's `namespace WispSec { ... }`
    // block, so it must NOT declare its own namespace or usings.
    public static class Program
    {
        public static int Main(string[] args)
        {
            Report report = new Report();
            try
            {
                string mode = null;
                string target = null;
                string kind = "auto";
                string hasSecrets = "0";

                for (int i = 0; i < args.Length; i++)
                {
                    string key = args[i];
                    string val = (i + 1 < args.Length) ? args[i + 1] : null;
                    if (key == "-Mode" || key == "--mode") { mode = val; i++; }
                    else if (key == "-Path" || key == "--path") { target = val; i++; }
                    else if (key == "-Kind" || key == "--kind") { kind = val; i++; }
                    else if (key == "-HasSecrets" || key == "--has-secrets") { hasSecrets = val; i++; }
                }

                if (mode == null || target == null)
                {
                    report.ok = false;
                    report.reason = "BAD_ARGS";
                    report.detail = "Mode and Path are required";
                    System.Console.Out.WriteLine(report.ToJson());
                    return 0;
                }

                SecurityIdentifier current = Acl.CurrentSid();

                if (mode == "ensure-private-dir") EnsurePrivateDir(report, target, hasSecrets, current);
                else if (mode == "prepare-file") PrepareFile(report, target, current);
                else if (mode == "verify-config") VerifyConfig(report, target, current);
                else if (mode == "verify-ancestors") VerifyAncestors(report, target, current);
                else Verify(report, target, kind, current);
            }
            catch (Exception ex)
            {
                report.ok = false;
                if (report.reason == null) report.reason = "HELPER_EXCEPTION";
                string inner = "";
                if (ex.InnerException != null) inner = " :: " + ex.InnerException.Message;
                report.detail = ex.GetType().Name + " :: " + ex.Message + inner;
            }

            // one line of JSON; the path is never echoed back
            System.Console.Out.WriteLine(report.ToJson());
            return 0;
        }

        // Copy the identity/security facts from a verified child report onto the outer one.
        // The Report defaults are 0/'0'; identityOf() rejects those sentinels, so a success
        // branch that forgets to forward them makes the identity unusable downstream.
        private static void CopyIdentity(Report target, Report source)
        {
            target.nlinks = source.nlinks;
            target.volumeSerial = source.volumeSerial;
            target.fileIndex = source.fileIndex;
            target.ownerSid = source.ownerSid;
            target.daclProtected = source.daclProtected;
            target.daclPresent = source.daclPresent;
            target.aceCount = source.aceCount;
            target.aceSummary = source.aceSummary;
        }

        private static bool PathExists(string p)
        {
            return System.IO.File.Exists(p) || System.IO.Directory.Exists(p);
        }

        // ---------------------------------------------------------------
        // ensure-private-dir
        // ---------------------------------------------------------------
        private static void EnsurePrivateDir(Report report, string target, string hasSecrets, SecurityIdentifier current)
        {
            report.isDir = true;

            if (!PathExists(target))
            {
                // Born private: Directory.CreateDirectory(path, DirectorySecurity)
                report.persistentAcls = Acl.VolumeHasPersistentAcls(target);
                if (!report.persistentAcls)
                {
                    report.reason = "NO_PERSISTENT_ACLS";
                    return;
                }

                DirectorySecurity dsec = new DirectorySecurity();
                dsec.SetOwner(current);
                dsec.SetAccessRuleProtection(true, false);
                InheritanceFlags inh = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
                FileSystemAccessRule rule = new FileSystemAccessRule(
                    current,
                    FileSystemRights.FullControl,
                    inh,
                    PropagationFlags.None,
                    AccessControlType.Allow);
                dsec.AddAccessRule(rule);
                System.IO.Directory.CreateDirectory(target, dsec);

                Report verify = new Report();
                verify.isDir = true;
                RawSecurityDescriptor sd3 = Acl.ReadRaw(target, true, verify);
                if (sd3 == null)
                {
                    report.reason = "VERIFY_AFTER_CREATE:" + verify.reason;
                    return;
                }
                Acl.CheckPrivate(sd3, verify, current, true, true);
                if (verify.ok)
                {
                    report.ok = true;
                    CopyIdentity(report, verify);
                    report.detail = "created";
                }
                else
                {
                    report.reason = "VERIFY_AFTER_CREATE:" + verify.reason;
                }
                return;
            }

            // Exists: never follow a reparse point (it could redirect us anywhere)
            if (Acl.IsReparsePoint(target))
            {
                report.reason = "REPARSE_POINT";
                return;
            }

            report.persistentAcls = Acl.VolumeHasPersistentAcls(target);
            if (!report.persistentAcls)
            {
                report.reason = "NO_PERSISTENT_ACLS";
                return;
            }

            RawSecurityDescriptor sd = Acl.ReadRaw(target, true, report);
            if (sd == null) return; // ReadRaw already set report.reason

            Report strict = new Report();
            strict.isDir = true;
            strict.nlinks = report.nlinks;
            // owner / identity live on the Report that ReadRaw populated (report), so
            // they must be forwarded or every strict check fails with OWNER_MISMATCH.
            strict.ownerSid = report.ownerSid;
            strict.volumeSerial = report.volumeSerial;
            strict.fileIndex = report.fileIndex;
            Acl.CheckPrivate(sd, strict, current, true, true);

            if (strict.ok)
            {
                // Already private: nothing to change, so the "no ACL changes once key
                // material exists" rule is trivially satisfied. This is the normal
                // steady state for every write after the first one.
                report.ok = true;
                CopyIdentity(report, strict);
                return;
            }

            if (hasSecrets == "1")
            {
                // The directory may already hold key material: it must ALREADY be
                // private. Applying a new DACL here would be "widen then verify",
                // which design 3.2 line 180 forbids.
                report.reason = "ALREADY_HAS_SECRETS:" + strict.reason;
                return;
            }

            if (current.Value == report.ownerSid)
            {
                // Conversion is allowed without the privileged-membership check:
                // the current user already owns it.
                ConvertExisting(report, target, sd, current);
                return;
            }

            // Conversion is only allowed when the current user owns the directory,
            // or when the owner is a privileged principal the current process is
            // a member of (documented threat-model boundary: administrator takeover
            // is out of scope, and no *ordinary* principal can rebind it).
            SecurityIdentifier ownerSidObj = new SecurityIdentifier(report.ownerSid);
            bool ownerPrivileged = Acl.IsPrivilegedOwner(ownerSidObj);
            bool memberOfOwner = false;
            if (ownerPrivileged) memberOfOwner = Acl.CurrentIsMemberOf(ownerSidObj);

            if (!memberOfOwner)
            {
                report.reason = "NOT_CONVERTIBLE:OWNER_MISMATCH";
                return;
            }

            ConvertExisting(report, target, sd, current);
        }

        // Shared by both conversion entry points (owner is current user, or owner is
        // a privileged principal we belong to).
        private static void ConvertExisting(Report report, string target, RawSecurityDescriptor sd, SecurityIdentifier current)
        {
            Report conv = new Report();
            Acl.CheckConvertible(sd, conv, current);
            if (!conv.ok)
            {
                report.reason = "NOT_CONVERTIBLE:" + conv.reason;
                return;
            }

            Acl.ApplyPrivate(target, true, current);

            Report verify = new Report();
            verify.isDir = true;
            RawSecurityDescriptor sd2 = Acl.ReadRaw(target, true, verify);
            if (sd2 == null)
            {
                report.reason = "VERIFY_AFTER_CONVERT:" + verify.reason;
                return;
            }

            Acl.CheckPrivate(sd2, verify, current, true, true);
            if (verify.ok)
            {
                report.ok = true;
                CopyIdentity(report, verify);
                report.detail = "converted";
            }
            else
            {
                report.reason = "VERIFY_AFTER_CONVERT:" + verify.reason;
            }
        }

        // ---------------------------------------------------------------
        // prepare-file
        // ---------------------------------------------------------------
        private static void PrepareFile(Report report, string target, SecurityIdentifier current)
        {
            report.isDir = false;

            if (!PathExists(target))
            {
                report.reason = "MISSING";
                return;
            }
            if (Acl.IsReparsePoint(target))
            {
                report.reason = "REPARSE_POINT";
                return;
            }

            report.persistentAcls = Acl.VolumeHasPersistentAcls(target);
            if (!report.persistentAcls)
            {
                report.reason = "NO_PERSISTENT_ACLS";
                return;
            }

            Acl.ApplyPrivate(target, false, current);

            Report verify = new Report();
            verify.isDir = false;
            RawSecurityDescriptor sd4 = Acl.ReadRaw(target, false, verify);
            if (sd4 == null)
            {
                report.reason = "VERIFY_AFTER_PREPARE:" + verify.reason;
                return;
            }

            Acl.CheckPrivate(sd4, verify, current, false, false);
            if (verify.ok)
            {
                report.ok = true;
                report.aceCount = verify.aceCount;
                report.aceSummary = verify.aceSummary;
                report.nlinks = verify.nlinks;
                report.volumeSerial = verify.volumeSerial;
                report.fileIndex = verify.fileIndex;
            }
            else
            {
                report.reason = "VERIFY_AFTER_PREPARE:" + verify.reason;
            }
        }

        // ---------------------------------------------------------------
        // verify-config
        // ---------------------------------------------------------------
        private static void VerifyConfig(Report report, string target, SecurityIdentifier current)
        {
            // providers.json: must not be writable/replaceable by ordinary principals.
            report.isDir = false;

            if (!PathExists(target))
            {
                report.ok = true;
                // **这里必须是空串，不能是 null。**
                //
                // PowerShell 把 `$report.reason = $null` 赋给 C# string 字段时，
                // 会转成 `""` 而不是真的 null（PS 的 $null 在赋值语境下
                // 等价于空值转换）。旧实现因此输出 `"reason":""`。
                //
                // 为保证两个 helper 输出逐字节一致（P6 会严格对比），
                // 这里也写空串。下游按 `reason == null || reason == ""` 判定即可。
                report.reason = "";
                report.detail = "absent";
                return;
            }
            if (Acl.IsReparsePoint(target))
            {
                report.reason = "REPARSE_POINT";
                return;
            }

            report.persistentAcls = Acl.VolumeHasPersistentAcls(target);
            if (!report.persistentAcls)
            {
                report.reason = "NO_PERSISTENT_ACLS";
                return;
            }

            RawSecurityDescriptor sdC = Acl.ReadRaw(target, false, report);
            if (sdC != null) Acl.CheckConfigWritable(sdC, report, current, report.ownerSid);
        }

        // ---------------------------------------------------------------
        // verify-ancestors
        // ---------------------------------------------------------------
        private static void VerifyAncestors(Report report, string target, SecurityIdentifier current)
        {
            // Read-only walk of every component strictly above the target. Never modifies
            // any ACL (design 3.2 line 189: ancestors are checked, not repaired).
            List<string> problems = new List<string>();
            int walked = 0;
            string cursor = target;

            while (true)
            {
                string parent = System.IO.Path.GetDirectoryName(cursor);
                if (string.IsNullOrEmpty(parent)) break;
                if (parent == cursor) break;

                cursor = parent;
                walked += 1;

                if (!PathExists(cursor))
                {
                    problems.Add("ANCESTOR_MISSING");
                    break;
                }
                if (Acl.IsReparsePoint(cursor))
                {
                    problems.Add("ANCESTOR_REPARSE");
                    break;
                }
                if (!Acl.VolumeHasPersistentAcls(cursor))
                {
                    problems.Add("NO_PERSISTENT_ACLS");
                    break;
                }

                Report ancestor = new Report();
                ancestor.isDir = true;
                RawSecurityDescriptor sdA = Acl.ReadRaw(cursor, true, ancestor);
                if (sdA == null)
                {
                    problems.Add("ANCESTOR_READ:" + (ancestor.reason ?? ""));
                    break;
                }

                Report check = new Report();
                Acl.CheckAncestor(sdA, check, current);
                if (!check.ok)
                {
                    problems.Add(check.reason ?? "ANCESTOR_CHECK_FAILED");
                    break;
                }

                // stop at the volume root
                string parentOfParent = System.IO.Path.GetDirectoryName(cursor);
                if (string.IsNullOrEmpty(parentOfParent) || parentOfParent == cursor) break;
                if (System.Text.RegularExpressions.Regex.IsMatch(cursor, @"^[A-Za-z]:\\?$")) break;
            }

            report.ok = (problems.Count == 0);
            report.aceCount = walked;
            if (!report.ok)
            {
                // problems always has exactly one element (every branch breaks), but
                // dedupe anyway so the contract matches the PowerShell version.
                List<string> unique = new List<string>();
                foreach (string p in problems) if (!unique.Contains(p)) unique.Add(p);
                report.reason = string.Join(",", unique.ToArray());
            }
        }

        // ---------------------------------------------------------------
        // verify (default)
        // ---------------------------------------------------------------
        private static void Verify(Report report, string target, string kind, SecurityIdentifier current)
        {
            bool isDir = false;

            if (!PathExists(target))
            {
                report.reason = "MISSING";
                return;
            }

            if (kind == "auto") isDir = System.IO.Directory.Exists(target);
            else isDir = (kind == "dir");

            report.isDir = isDir;

            if (Acl.IsReparsePoint(target))
            {
                report.reparse = true;
                report.reason = "REPARSE_POINT";
                return;
            }

            report.persistentAcls = Acl.VolumeHasPersistentAcls(target);
            if (!report.persistentAcls)
            {
                report.reason = "NO_PERSISTENT_ACLS";
                return;
            }

            RawSecurityDescriptor sd5 = Acl.ReadRaw(target, isDir, report);
            if (sd5 != null) Acl.CheckPrivate(sd5, report, current, isDir, isDir);
        }
    }
