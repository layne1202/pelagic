# Security Policy · 安全策略

## Supported Versions · 支持维护的版本

Only the latest published minor/patch release on [GitHub Releases](https://github.com/layne1202/pelagic/releases/latest) receives active security fixes.

| Version | Supported |
| --- | --- |
| Latest (`0.14.x`) | Yes |
| `< 0.14.0` | No (please upgrade to the latest release) |

## Verifying Downloads · 校验安装包完整性

Every official Pelagic release is published exclusively via [`layne1202/pelagic` GitHub Releases](https://github.com/layne1202/pelagic/releases) and includes `SHA256SUMS.txt` as well as per-asset SHA-256 digests.

### Windows (PowerShell)
```powershell
Get-FileHash .\Pelagic-Setup-<version>-x64.exe -Algorithm SHA256
```

### macOS (Terminal)
```bash
shasum -a 256 Pelagic-<version>-mac-arm64.dmg
```

Compare the output against the matching entry in `SHA256SUMS.txt` or on `https://c6si.com/pelagic`.

## Security Architecture Highlights
- Electron renderer runs with `contextIsolation: true`, `nodeIntegration: false`, and strict IPC sender origin verification.
- The bundled local Python NetCDF/MAT backend binds strictly to `127.0.0.1` on an ephemeral OS port (`--port 0`) and enforces per-session cryptographic Bearer token authentication.
- External links are restricted to allowlisted `https://` URLs; auto-update downloads verify SHA-256 digests against GitHub Release asset metadata before launching installers.

## Reporting a Vulnerability · 报告安全漏洞

Please **do not** disclose security vulnerabilities in public GitHub issues.

1. Use GitHub's private vulnerability reporting feature (**Security → Advisories → Report a vulnerability**) on [`layne1202/pelagic`](https://github.com/layne1202/pelagic/security/advisories/new), **or**
2. Submit a private report via the in-app **Help → Feedback** form clearly prefixed with `[SECURITY]`.

Please include the affected Pelagic version, OS/architecture, reproduction steps, and potential impact. We aim to acknowledge reports within 7 days.
