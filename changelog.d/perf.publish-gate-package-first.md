scope: release
note: The publish gate runs the package gate before the source gate and skips the source gate when the package gate does not pass, so a package failure no longer costs a full repository test run.
