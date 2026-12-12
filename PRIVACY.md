# Privacy policy

Last updated: 13 December 2026

This policy covers the RecallRadius app for Jira, published by Dhiraj J S.

## What the app stores

RecallRadius keeps this data in Atlassian Forge storage:

- The equipment list a project administrator imports: asset tags, names, manufacturers, models, serial and lot numbers,
  UDIs and locations
- Recall matches, outcomes, notes and history
- Project settings
- The Atlassian account ID and display name of people who record outcomes, close recalls or reopen them
- The Atlassian account ID of the person chosen to own new work items

The app does not need patient information. Do not enter it in notes or equipment lists.

## What the app writes to Jira

The app creates work items and comments in your project. Closure records include the names of the people who recorded
outcomes. Work items and comments belong to your Jira site, so deleting the app's data does not remove them.

## What leaves Atlassian

The app calls one outside service, `api.fda.gov`, run by the US Food and Drug Administration.

- Daily checks send model numbers, catalog numbers and the product part of UDIs.
- **Check a device** also sends the serial and lot number you type.
- No names, account IDs, locations, asset tags, notes or outcomes are sent.

The app reports the account IDs it stores to Atlassian once a week, as Atlassian requires, to learn which accounts have
been closed or changed. When an account is closed, the app erases its ID and name. When an account has changed, the app
fetches the current name.

The app has no analytics or advertising, and the data is not sold. If you use the app through Rovo or an MCP client,
the provider of that service also handles what you ask and the answers it receives.

## Who can see the data

People see a project's data only if their Jira permissions let them browse that project. The developer can read the
app's error logs, which may contain technical details such as project IDs and recall numbers.

## Deleting the data

A project administrator can delete everything stored for a project in **Settings**. After that, or after the app is
uninstalled, Atlassian keeps backup copies for a limited time under its own retention rules.

## Questions

Open an issue at https://github.com/DHIRAJ-J-S/recall-radius/issues. Issues are public, so leave out personal data and
device details.
