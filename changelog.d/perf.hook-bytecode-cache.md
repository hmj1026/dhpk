scope: hooks
note: Bash hooks now cache Python bytecode in the plugin's `scripts/hooks/_lib/__pycache__`, cutting each command gate call from about 150-250 ms to about 50 ms.
