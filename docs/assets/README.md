# README artwork

The [README poster](readme-poster.png) is a 1600 × 960 composition of the original
Steelkeep lockup, Inter and a level crop of the dashboard screenshot below. The
[poster workflow](https://github.com/grootbro/steelkeep/actions/runs/48625433279)
renders the composition in isolated Chromium. The poster in the README links to
the full dashboard capture.

## Full dashboard captures

The two 1440 × 1323 PNG files are direct captures of the compiled Steelkeep
dashboard in Chromium. They use matching light and dark themes and show the
snapshot totals, UTC activity chart, latest jobs and volume breakdown.

The [capture run](https://github.com/grootbro/steelkeep/actions/runs/48620204250)
used commit `aa3c326965118fd8dcff58e47b8995537be5d9f7` and generated example
connections, jobs and snapshots in an isolated PostgreSQL database. The archival
sizes and job outcomes are fixture records. The captures contain no production
data or credentials. See the separate [PostgreSQL recovery proof](../google-drive.md#postgresql-recovery-proof)
for a real dump, upload, download and restore with independent validation.

The logo is the original artwork in [`public/brandassets`](../../public/brandassets).
