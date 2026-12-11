# Spinal Organ Analysis

The Spinal Organ Analysis is a module designed to gather and process analytics from the spinal database. It initiates bindings and computations utilizing the service provided by [Spinal Model Analysis](https://github.com/spinalcom/spinal-model-analysis).

## Architecture

To get a deeper understanding of how the Spinal Organ Analysis works, refer to the following schematics:
- **Analytic Global Architecture**: [View Schematic](docs/Analytic_global_architecture.pdf)
- **Analytic Input documentation**: [View Schematic](docs/Analytic_input_architecture.pdf)
- **Analytic Config Documentation**: [View Schematic](docs/Analytic_config_architecture.pdf)
- **Analytic Organ Workflow**: [View Schematic](docs/Analytic_organ_workflow.pdf)
- **Analytic Execution**: [View Schematic](docs/Analytic_exec.pdf)

## Getting Started

These instructions will guide you on how to install and make use of the Spinal Organ Analysis.

### Prerequisites

This module requires a `.env` file in the root directory with the following variables:

```bash
USER_ID=                      # The id of the user connecting to the spinalhub
USER_PASSWORD=                # The password of the user connecting to the spinalhub
SPINALHUB_IP=                 # The IP address of the spinalhub
SPINALHUB_PROTOCOL=           # The protocol for connecting to the spinalhub (http or https)
SPINALHUB_PORT=               # The port for connecting to the spinalhub
DIGITALTWIN_PATH=             # The path of the digital twin in the spinalhub
UPDATE_ANALYTIC_QUEUE_TIMER=  # Time (in ms) between each update of the analytic queue
ORGAN_NAME=                   # The name of the organ
REPORT_TIMER=                 # Time (in ms) between each report
HEARTBEAT_TIMER=              # Time (in ms) between two signs of life (optional, 30000 by default)

TWILIO_SID=                   # The SID of the Twilio account (optional)
TWILIO_TOKEN=                 # The token of the Twilio account (optional)
TWILIO_NUMBER=                # The phone number for sending SMS (optional)

GSERVICE_ACCOUNT_KEY=         # The key of the Google service account (optional)
GSERVICE_ACCOUNT_EMAIL=       # The email of the Google service account (optional)
GSPACE_NAME=                  # The name of the Google Space (optional)
```

### Installation

Clone this repository in the directory of your choice. Navigate to the cloned directory and install the dependencies using the following command:
    
```bash
npm install
```

To build the module, run:

```bash
npm run build
```

### Usage

Start the module with:

```bash
npm run start
```

Or using [pm2](https://pm2.keymetrics.io/docs/usage/quick-start/)
```bash
pm2 start node dist/index.js
```

To run the tests of the bookkeeping that needs no hub (`src/runGuard.ts`):

```bash
npm test
```

## Triggers that fire during a run

A trigger does not wait for the run it started before: an interval shorter than the run, a CRON time
while the night's run goes on, a value that changes while its room is being computed. The analysis
module does not start a run that would overlap one in progress — a run on all the work nodes overlaps
any run of the same analysis; a COV run on one work node overlaps a run on all of them, or one on the
same work node. It keeps a `skipped` report and throws `AnalysisRunSkippedError`.

The organ does not take that for a failure:

- **A time trigger (interval, CRON)** fires again by itself. The skip is counted. The log says it at
  the first skip of a streak, then in one line when the run ends:
  `Analysis "X": 4 trigger(s) skipped while it ran (2 min 05 s) — its runs outlast its triggers.`
  With spinal-model-analysis 3.12.0 the skips in a row are one report (`skippedCount`), and the run
  health tells the analysis as `overlapping`.
- **A COV trigger** does not fire again: the value changed, and will not change again to say so. The
  run is held — one per work node and trigger, the last change wins — and starts when the run in
  progress is over. Held runs go one after the other. They are dropped with the binds when the
  analysis is removed, deactivated or changed. With spinal-model-analysis 3.12.0 the organ asks the
  module first (`wouldRunOverlap`), so no `skipped` report is kept for a run that only waited; with
  an older module the run is held after the module skipped it.

## Sign of life

Every `HEARTBEAT_TIMER` ms the organ writes a heartbeat in its assignment record
(`/etc/Organs/Analysis/<ORGAN_NAME>`): the time, its interval, when the process started, the module
version, how many analyses it runs. The run health (spinal-model-analysis 3.12.0,
`GET /api/v1/analysis/health`) reads it: an Active analysis whose organs stopped is told `organ-down`
instead of only `late`. The heartbeat has its own timer, so a long sync is not a stopped organ. With
an older module the organ writes none, and nothing is claimed about it.
