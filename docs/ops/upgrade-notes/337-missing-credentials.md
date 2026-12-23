# An import names the credentials it could not fill in (#337, D-623)

The `notices` of an import and of a backup restore now name each connector that is left without a credential that the file masks, and each one whose credential here the file takes away. They were empty for these before, so a script that treats any notice as a problem will stop at a new channel with credentials. Migration `0039` adds two empty columns.

Until somebody enters such a credential, exports have `__REDACTED__` for it. Channels imported before the upgrade are exported as before, without it: enter their credentials, or import their files once more.
