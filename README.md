# RecallRadius

RecallRadius is a Jira app for hospital equipment teams. It compares an equipment list with FDA medical device recalls,
shows which individual devices are affected and why, and tracks each one until it has been dealt with.

A recall notice often names a model and then a long list of serial numbers, lots or ranges. Knowing that a hospital owns
the model is not enough. Someone has to find out which units are covered, where they are, and what was done about each.

## What it does

- **Matches single devices.** It reads serial lists, lot lists, ranges and "all units" wording from the recall text.
  Scanned UDI barcodes work too.
- **Shows its evidence.** Every match links to its FDA record and quotes the part of the text the decision rests on.
- **Sends unclear cases to a person.** Each device is marked as one of:
  - **Affected**: the recall names this unit or covers every unit.
  - **Needs review**: the recall text, or the equipment record, is not clear enough to decide. A recall limited to one
    software version always lands here, because an equipment list does not say which version is installed.
  - **Not in the list**: the model is recalled, but this unit's number is not listed.
- **Opens the work item.** When a Class I recall affects a device, RecallRadius opens a Jira work item with the devices,
  their locations and the FDA instructions. It sets the priority, due date and labels, and assigns the person chosen in
  **Settings**.
- **Keeps the record.** Each outcome is saved with a note, a name and a time, and earlier outcomes stay in the history.
  A recall closes only when every device has a final outcome, and the closure record is added to the work item.
  Changing anything after that means reopening it and saying why.
- **Checks every day.** It reads the last year of recalls, plus older unfinished ones that mention your models. If a
  later check finds another device, a closed recall is reopened. If the FDA ends a recall, your open devices stay open.
- **Answers in chat.** The Recall Coordinator agent in Rovo can check a device, list what is outstanding and record an
  outcome. Recording takes two steps: a preview, then a confirmation code that fits only that change. Its
  `work-through-recall` skill takes a person through a whole recall, one device at a time, and writes shift handovers.

RecallRadius supports staff checks and does not replace them. FDA data can be late or incomplete, so a device with no
match is not proven safe. Confirm every match against the manufacturer's notice.

## Why Jira

Alert services and some maintenance systems also match recalls to equipment. The work that follows involves people
outside the equipment team: nurses on the ward, purchasing, risk management and the manufacturer. In Jira, each recall
becomes a work item with an owner, a due date, comments and permissions those people already use.

## Try it

1. Open a Jira project where you are an administrator, and choose **RecallRadius** in the project navigation.
2. Choose **Try a sample hospital**. The 16 devices are made up, but they are checked against live FDA records.
3. Wait for the check to finish, usually about a minute.
4. Under **Act now**, open the ICU Medical Plum Duo recall (event 99192). INF-1001 and INF-1004 are the same pump model.
   INF-1001 is in the recall's serial list and INF-1004 is not.
5. Choose **Open work item**, then select the outstanding devices and choose **Record outcome**.
6. Choose **Close recall**, then look at the closure record on the work item.
7. Open Rovo chat, pick **Recall Coordinator**, and ask "What recalls still need work?"

With the sample, work items are opened automatically only after you save the project's **Settings**.

## Use your own equipment

Import a CSV file with a header row and up to 10,000 devices.

| Column | Needed |
| --- | --- |
| Asset tag | Yes, and unique |
| Manufacturer | Yes |
| Model, Catalog number or UDI | At least one |
| Serial number, Lot number | Strongly recommended. Without them most matches need review. |
| Name, Location | Optional |

The import says which devices have too little information to match. CSV files saved by older versions of Excel work too.

## Connect an MCP client

The four agent actions are also MCP tools. A site or organization administrator has to switch them on first, in
Atlassian Administration under **Apps > Sites > your site > Connected apps > RecallRadius**. Then add this address to
the MCP client as a remote server and sign in with your Atlassian account:

```
https://mcp.atlassian.com/forge/<app UUID>
```

The UUID is the last part of `app.id` in `manifest.yml`. Every call runs with the permissions of the person who signed in.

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

- Equipment lists, matches, outcomes and history are kept in Forge storage, including the names of the people who
  recorded them. A project administrator can delete all of it in **Settings**.
- Names and account IDs are kept in one record per person. Once a week the app reports those IDs to Atlassian, erases the
  details of closed accounts and refreshes changed ones.
- Daily checks send model numbers, catalog numbers and the product part of UDIs to `api.fda.gov`. **Check a device**
  also sends the serial and lot number you type. No names, locations, asset tags or outcomes are sent.
- Everything read from or written to a project is checked against the Jira permissions of the person using it: browse to
  view, edit to record, create to open work items, and administer to import or change settings. The agent's device check
  reads only public FDA data, so anyone who can use the app can run it.

## How the code is laid out

| File | Purpose |
| --- | --- |
| `src/matcher.js` | Decides whether a recall covers a device, and why |
| `src/scan.js` | Runs a full check and saves the results |
| `src/cases.js` | Steps people take: record outcomes, open, close and reopen |
| `src/fda.js`, `src/jira.js`, `src/store.js` | openFDA, Jira and storage |
| `src/progress.js` | What counts as done |
| `src/csv.js` | Reads equipment files |
| `src/index.js` | Entry points and permission checks |
| `src/frontend/` | The project page and the work item panel |
| `skills/work-through-recall/` | The steps the Rovo agent follows to finish a recall |

## Data source

Recall data comes from [openFDA](https://open.fda.gov/apis/device/recall/). openFDA and the FDA do not endorse this app.

## Policies

[Privacy policy](PRIVACY.md) and [terms of service](TERMS.md)

## License

[MIT](LICENSE)
