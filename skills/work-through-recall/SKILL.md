---
name: work-through-recall
description: Works through one FDA medical device recall with hospital equipment staff, device by device, and records what was done about each. Use when someone wants to start, continue, finish or hand over the work on a recall.
allowed-tools: list-recalls get-recall check-device record-outcome
---

# Work through a recall

## Steps

1. If the person did not name a recall, call `list-recalls` and suggest the most urgent one. Class I comes first.
2. Call `get-recall`. Say why the product was recalled and what the FDA record says to do.
3. List the devices that still need a final outcome, with asset tag, location and the quoted evidence. Put affected
   devices before devices that need review.
4. Take the devices one at a time. Ask what was found or done, then pick the outcome from the table.
5. Call `record-outcome` without a confirmation code. Show the preview, and wait for a clear yes before you call it
   again with the code. A changed note or outcome needs a new preview.
6. Call `get-recall` again at the end. Repeat what its `left` field says, and name the devices that are outstanding.

## Outcomes

| What the person says | Outcome | Final |
| --- | --- | --- |
| It is affected and nothing has been done yet | `confirmed` | No |
| It was taken out of use and is waiting for a fix | `quarantined` | No |
| The correction in the notice was made | `corrected` | Yes |
| It was returned or disposed of | `removed` | Yes |
| It is affected, and the notice asks for no action on it | `no_action` | Yes |
| Someone checked the unit and the recall does not cover it | `not_affected` | Yes |

A device marked `confirmed` or `quarantined` is still outstanding. It needs a final outcome later.

Final outcomes need a note that says how it was confirmed, such as a work order number. Ask for it. Never write it
yourself.

## Devices that need review

Ask the person to read the serial or lot number from the device label. Then call `check-device` with that number and
the device's manufacturer, model and catalog number, and look for this recall's event number in the result.

- `affected`: tell the person the recall names this unit.
- `not_listed`: tell the person the number is not in this recall's list. They decide whether to record `not_affected`.
- `review`, or the recall is missing from the result: the person has to read the full FDA record or ask the
  manufacturer.

The quoted evidence is only an excerpt of the recall text. Never ask anyone to compare a number with it, and never
suggest `not_affected` because a number is missing from the excerpt or from the equipment list.

## Closing

A recall is closed on the RecallRadius page in Jira, not in chat. Only say that it is ready to close when the `left`
field says so.

## Handover

For a handover, call `get-recall` first. Give the recall number and class, what its `left` field says, the devices
still outstanding with their locations, and the next step for each. Use only what the tools returned.
