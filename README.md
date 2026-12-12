# RecallRadius

RecallRadius is a Jira app for hospital equipment teams. It compares an equipment list with FDA medical device recalls,
shows which individual devices are affected and why, and tracks each one until it has been dealt with.

A recall notice often names a model and then a long list of serial numbers, lots or ranges. Knowing that a hospital owns
the model is not enough. Someone has to find out which units are covered, where they are, and what was done about each.

## What it does

- **Matches single devices.** It reads serial lists, lot lists, ranges and "all units" wording from the recall text.
- **Shows its evidence.** Every match quotes the words in the FDA record that it is based on.
- **Sends unclear cases to a person.** Each device is marked as one of:
  - **Affected**: the recall names this unit or covers every unit.
  - **Needs review**: the recall text, or the equipment record, is not clear enough to decide.
  - **Not in the list**: the model is recalled, but this unit's number is not listed.
- **Keeps track in Jira.** Open a work item for a recall, record an outcome and a note for each device, and close the
  recall only when every device is accounted for. The closure record is added to the work item.
- **Checks every day.** It reads the last year of recalls, plus older unfinished ones that mention your models.
- **Answers in chat.** The Recall Coordinator agent in Rovo can check a device, list what is outstanding and record an
  outcome after you confirm it. The same four tools are available through an MCP server.

RecallRadius supports staff checks and does not replace them. FDA data can be late or incomplete, so a device with no
match is not proven safe. Confirm every match against the manufacturer's notice.

## Try it

1. Open a Jira project where you are an administrator, and choose **RecallRadius** in the project navigation.
2. Choose **Try a sample hospital**. The 23 devices are made up, but they are checked against live FDA records.
3. Wait for the check to finish, usually a minute or two.
4. Open a recall, choose **Open work item**, and record an outcome for each device.
5. Choose **Close recall**, then look at the closure record on the work item.
6. Open Rovo chat, pick **Recall Coordinator**, and ask "What recalls still need work?"

## Use your own equipment

Import a CSV file with a header row and up to 10,000 devices.

| Column | Needed |
| --- | --- |
| Asset tag | Yes, and unique |
| Manufacturer | Yes |
| Model, Catalog number or UDI | At least one |
| Serial number, Lot number | Strongly recommended. Without them most matches need review. |
| Name, Location | Optional |

## Install from source

You need Node.js 22 or later, an Atlassian site, and the [Forge CLI](https://developer.atlassian.com/platform/forge/getting-started/).

```sh
npm install
npm test
forge login
forge register
forge deploy
forge install
```

`forge register` replaces the app ID in `manifest.yml` with your own.

openFDA works without a key. To raise its daily limit, get a free key from
[open.fda.gov](https://open.fda.gov/apis/authentication/) and run `forge variables set --encrypt OPENFDA_API_KEY <key>`
before you deploy.

## Data and permissions

- Equipment lists, matches and outcomes are kept in Forge storage. A project administrator can delete them in
  **Settings**.
- Daily checks send model and catalog numbers to `api.fda.gov`. **Check a device** also sends the serial number, lot
  number and UDI you type. No names, locations, asset tags or outcomes are sent.
- Every screen and agent action checks the Jira permissions of the person using it: browse to view, edit to record,
  create to open work items, and administer to import or change settings.

## How the code is laid out

| File | Purpose |
| --- | --- |
| `src/matcher.js` | Decides whether a recall covers a device, and why |
| `src/scan.js` | Runs a full check and saves the results |
| `src/cases.js` | Steps people take: record outcomes, open and close |
| `src/fda.js`, `src/jira.js`, `src/store.js` | openFDA, Jira and storage |
| `src/index.js` | Entry points and permission checks |
| `src/frontend/` | The project page and the work item panel |

## Data source

Recall data comes from [openFDA](https://open.fda.gov/apis/device/recall/). openFDA and the FDA do not endorse this app.

## License

[MIT](LICENSE)
