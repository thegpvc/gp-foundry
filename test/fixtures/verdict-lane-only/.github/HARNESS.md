<!-- GENERATED FROM harness.dot — DO NOT EDIT. Run `gp-foundry build`. -->

# verdict-lane-only — agent harness

```mermaid
flowchart TD
  start(["start<br/><small>start</small>"])
  approver["approver<br/><small>pr-review</small>"]
  gate[/"gate<br/><small>merge-gate · merge off → check gp-foundry/approval (gate)</small>"/]
  start -->|"pull_request.opened, pull_request.synchronize"| approver
  approver -->|"verdict=approve"| gate
```

## Triggers

| Workflow | Runs on |
|----------|---------|
| `approver` | schedule: `*/15 * * * *` · workflow_dispatch · pull_request: opened, synchronize, ready_for_review |
| `gate` | schedule: `*/10 * * * *` · workflow_dispatch · pull_request: synchronize, reopened, ready_for_review, labeled, unlabeled, review_requested, review_request_removed · pull_request_review: submitted, dismissed · workflow_run: completed |
