// Source-gap (RULING-15b): no trusted source yet proves, for any running build and pin mode, that the pin fixes the
// conversation for the process lifetime. Both hosts stay unqualified. Fixtures substitute this module; it is not exported.
export function qualifiedBuild(_host: string, _mode: string, _build: string): boolean { return false; }
