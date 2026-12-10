# Third-party notices

## Interface and retention material

MIT License

Copyright (c) 2025 David Courtey

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the “Software”), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Fonts

Instrument Sans and Inter are self-hosted through Fontsource packages, under their supplied
OFL-1.1 font licenses. Keep package license notices when distributing built assets.

## Optional Microsoft SQL Server tooling

The source-only `tools/Steelkeep.DacFx` helper references Microsoft.SqlServer.DacFx
170.5.96. Microsoft binaries are not included in this repository or the base image.
That NuGet artifact has Microsoft Software License Terms, not this repository's MIT
license: https://www.nuget.org/packages/Microsoft.SqlServer.DacFx/170.5.96/License.
An operator provisioning that optional profile must retain the actual package terms,
notices and dependencies and review applicable distribution obligations. The helper
was not executed during the initial code-only phase. A later authorized checkpoint compiled it; the owner explicitly accepted Microsoft SQL Server terms for the isolated A-server acceptance stand on 31 October 2026. Runtime evidence is recorded separately.
