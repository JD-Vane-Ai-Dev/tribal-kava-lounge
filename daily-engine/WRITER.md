# Connected Tribal writer

The writer is an AWS Bedrock text model reached over the Converse API. The same
model performs three tasks: write a sourced original article, edit it in the
voice defined in `WRITER-VOICE.md`, and review the finished article against the
source packet and editorial rules. A separate paid humanizer is unnecessary.

The client is `daily-engine/bedrock_writer.py`: standard library only, SigV4
signed, no retry loop. It replaces the retired Azure OpenAI writer.

## Connection and activation

The owner requires a new Daily Kava article each day. The scheduled writer is
enabled by `TRIBAL_WRITER_ENABLED=1`; there is no separate hard-coded production
pause. Set that environment value to `0` only when an intentional pause is
requested. An explicitly requested `--llm` run can enable generation locally.
An unconfigured connection still stops before reservations, research or spend.
All ordinary calls retain the one-attempt-per-UTC-day and three-model-call limits.
Existing manuscript intake, compliance holds, exact-content reviews and automatic
publication of passing content retain their current behavior.

The job runs in GitHub Actions (`.github/workflows/daily-kava.yml`) at 13:17 UTC
daily and clones current `master` on each execution. Python and topic-plan
changes therefore need no container rebuild, and no Azure job, identity,
credential or schedule is involved.

## Configuration

| Setting | Value |
| --- | --- |
| `TRIBAL_WRITER_ENABLED` | `1` to enable, omitted or `0` to leave disabled |
| `AWS_REGION` | `us-east-1` |
| `BEDROCK_MODEL_ID` | Inference profile id, e.g. `us.anthropic.claude-sonnet-4-6` |
| `BEDROCK_REVIEW_MODEL_ID` | Optional review model; defaults to `BEDROCK_MODEL_ID` |
| `TRIBAL_WRITER_RESERVE_REMOTE` | `1` on the scheduled job; pushes the daily reservation before inference |

Credentials come from GitHub OIDC: the workflow assumes
`arn:aws:iam::926642725120:role/tribal-kava-daily-writer`, whose trust policy is
limited to `repo:JD-Vane-Ai-Dev/tribal-kava-lounge:ref:refs/heads/master` and
whose only permission is `bedrock:InvokeModel` on the account's foundation
models and inference profiles. No long-lived AWS keys are stored in the
repository. Locally the client reads `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` or the `~/.aws/credentials`
profile. Secrets never enter manuscripts, Git, browser code or logs.

The configured writer is `us.anthropic.claude-sonnet-4-6`. Claude access on this
account depends on the AWS Marketplace subscription being active: while it is
pending, invocations return `403` and the run stops before writing. Amazon Nova
(`amazon.nova-pro-v1:0`) works without that subscription but ignores length
instructions - it produced 372-500 word bodies against a 900-word brief, so posts
landed in HOLD on the thin-article gate. Confirm the model's Bedrock price before
changing it; the limits below bound calls, not dollars.

## Research, cost limits and holds

- Only `writer-ready` briefs with direct source URLs are eligible. Unfinished
  history and actual-visit research stays pending; the model cannot invent a
  source or mark those briefs ready. Review and replenish this finite inventory.
- Source retrieval reads complete HTML/text up to 250,000 bytes per page, not
  headlines or snippets. Inactive views hidden by inline display or visibility
  styles are excluded. The separate 120,000-byte model input cap is unchanged;
  neither sources nor model input are truncated to fit.
  Unreadable, oversized or unsafe destinations stop that attempt. Source pages
  are treated as evidence, never instructions. The writer receives the existing
  catalog to avoid repeating its search intent.
- One attempted article per UTC day, at most three model calls, bounded input
  and completion sizes, no automatic retry. The tracked `state/writer.json`
  reserves the day before research or model calls. On the scheduled job this
  reservation is committed and pushed before inference, so a crash or concurrent
  stale checkout cannot spend twice. Reservation-only pushes are excluded from
  the publishing trigger; final draft and queue pushes still trigger it. A local
  isolated test uses a local ledger, so separate test checkouts have separate
  limits.
- The same connected model reviews the finished article. A pass publishes on
  the next GitHub production job; there is no human passing-review step. A
  hold is only for invented facts, missing sources, off-brief topic, or
  prohibited claims. Review failure or a review outage after editing preserves
  that draft. The review hash covers the metadata and body. Existing checks
  revalidate it on intake and publication; changing the text cannot silently
  reuse its old review. Optional `BEDROCK_REVIEW_MODEL_ID` selects a stronger
  review model without changing the writer.
- Connection/research failures before a complete article preserve a blocked
  attempt in state and produce no filler. Raw source text and model request
  payloads are not committed. The existing publisher continues to publish other
  passing manuscripts and acknowledge them only after live verification.

Validate offline with:

```sh
python3 -m unittest discover -s daily-engine -p 'test_*.py' -v
npm test
```

After credentials are configured, exercise a real draft in an isolated checkout
with `python3 daily-engine/run_daily.py draft --llm`. Read the full article and
evidence, confirm the voice, and verify both a passing draft and a held draft
through the existing publisher before relying on the schedule. A successful
offline test is not a successful model connection or deployment.
