scope: status
note: Report a host project scope as installed only when that host has its own directory, receipt, or shared-receipt binding, so `.agents/` created by another host no longer makes `dhpk-install cursor status` or `codex-sync status` report a stale install.
