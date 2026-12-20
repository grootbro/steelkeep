# Inside Steelkeep

[Back to the project](../../README.md) · [Dashboard](#dashboard) · [Server discovery](#server-discovery) · [Recovery Center](#recovery-center)

## Dashboard

Check your latest jobs, compare storage use and spot gaps in the last 14 days of activity.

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

Search across database snapshots, Drive exports, server folders and disk images. Open a copy to review its destination or download an offline recovery kit.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="catalog-dark.png">
  <img src="catalog-light.png" alt="Recovery Center with searchable recovery points grouped by source, date and storage">
</picture>

[Full size · Light](catalog-light.png) · [Full size · Dark](catalog-dark.png)

## About these screenshots

The [capture run](https://github.com/grootbro/steelkeep/actions/runs/50657290105) used the compiled app at [54ae389](https://github.com/grootbro/steelkeep/commit/54ae389ea9d16f5fbe173bc65ed48add874b5ca6) with generated records in a disposable PostgreSQL database. All names, sizes and job outcomes are examples. For a tested restore, see the [PostgreSQL recovery proof](../google-drive.md#postgresql-recovery-proof).

The [poster workflow](https://github.com/grootbro/steelkeep/actions/runs/50664778471) renders the [1600 × 960 cover](readme-poster.png) with Inter, the [original logo](../../public/brandassets) and a proportional crop of the dark dashboard.
