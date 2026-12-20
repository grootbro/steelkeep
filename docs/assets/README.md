# Inside Steelkeep

[Back to the project](../../README.md) · [Dashboard](#dashboard) · [Server discovery](#server-discovery) · [Recovery Center](#recovery-center)

## Dashboard

See which schedules need attention, how many sources have a tested restore and how much space your database, Drive and server backups use.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="dashboard-dark.png">
  <img src="dashboard-light.png" alt="Steelkeep dashboard with a 14-day activity chart, latest jobs and storage breakdown">
</picture>

[Full size · Light](dashboard-light.png) · [Full size · Dark](dashboard-dark.png)

## Server discovery

Review what a Linux worker can see. Choose a detected engine to set up a connection or an approved folder to start a backup plan.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="discovery-dark.png">
  <img src="discovery-light.png" alt="Servers showing PostgreSQL, MongoDB and two approved folder suggestions">
</picture>

[Full size · Light](discovery-light.png) · [Full size · Dark](discovery-dark.png)

## Recovery Center

Search across database snapshots, Drive exports, server folders and disk images. Check a page of database and Drive snapshots for availability, or open a server archive to download its offline recovery kit.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="catalog-dark.png">
  <img src="catalog-light.png" alt="Recovery Center with searchable recovery points grouped by source, date and storage">
</picture>

[Full size · Light](catalog-light.png) · [Full size · Dark](catalog-dark.png)

## About these screenshots

The [capture run](https://github.com/grootbro/steelkeep/actions/runs/50668486219) used the compiled app at [22d19e9](https://github.com/grootbro/steelkeep/commit/22d19e90dc0ebe419a0d37debd680b37e0336a42) with generated records in a disposable PostgreSQL database. All names, sizes and job outcomes are examples. For a tested restore, see the [PostgreSQL recovery proof](../google-drive.md#postgresql-recovery-proof).

The [poster workflow](../../.github/workflows/readme-preview.yml) renders the [1600 × 960 cover](readme-poster.png) with Inter, the [original logo](../../public/brandassets) and a proportional crop of the dark dashboard.
