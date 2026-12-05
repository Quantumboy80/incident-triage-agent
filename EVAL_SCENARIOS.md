# Evaluation criteria for the 15 synthetic incident scenarios

The suite in `src/evals/runEval.ts` runs the production `TriageAgent` against 15 fixed requests. Each run is a real model-backed triage run, so the suite needs PostgreSQL, migrations, `OPENAI_API_KEY`, and a budget for provider calls. No scores are recorded in this document: these are the criteria the runner applies, not measured results.

## What is scored, and what is not

Each scenario produces one `EvalScenarioResult`. Three independent things are checked.

**Tool-call accuracy** is a set comparison. The expected set is always `searchLogs`, plus `getRecentCommits` when `includeCommits` is true, plus `getOpenIssues` when `includeIssues` is true. The observed set is the distinct tool names with at least one successful attempt. The score is the size of the intersection divided by the size of the union, so a missing expected tool and an unexpected extra tool both lower it. Argument correctness, call order, duplicate calls, and evidence quality are not measured.

**Root-cause accuracy** averages two components. Cause-term recall is the fraction of the scenario's expected terms found by case-insensitive substring match in `rootCause`, `impactSummary`, or any `evidence[].finding`. Sufficient-evidence match is `1` when the report's `insufficientEvidence` boolean equals the fixture's expectation, otherwise `0`. A missing or failed report scores `0` for both components.

**Operational metrics** are recorded per scenario and aggregated: wall-clock duration, input and output tokens summed across all model attempts, and estimated cost when both price-per-million variables are configured for that model family.

Severity, confidence, title wording, proposed fix quality, and evidence-source diversity are **not** scored. A run can score `1.0` while recommending a poor fix, which is why this suite is a regression signal rather than an acceptance test.

Score arithmetic follows directly from the two-term fixtures. With two expected terms, recall is `0`, `0.5`, or `1.0`. Root-cause accuracy is therefore `0`, `0.25`, `0.5`, `0.75`, or `1.0` depending on term hits and the evidence verdict. Tool accuracy is `1.0` for an exact set, `0.67` for two of three expected tools in a three-tool scenario, and `0.5` for one of two in a two-tool scenario.

## Scenario-by-scenario criteria

| # | ID | Service and window | Expected tools | Expected cause terms | `insufficientEvidence` |
|---|---|---|---|---|---|
| 1 | `payment-db-exhaustion` | payments-api, error, 15m | searchLogs, getRecentCommits, getOpenIssues | connection pool, database | false |
| 2 | `pool-limit-regression` | payments-api, warn, 1h | searchLogs, getRecentCommits, getOpenIssues | pool, connection | false |
| 3 | `charge-upstream-503` | payments-api, error, 15m | searchLogs, getRecentCommits, getOpenIssues | 503, pool | false |
| 4 | `worker-gateway-retries` | checkout-worker, error, 1h | searchLogs, getRecentCommits, getOpenIssues | retry, gateway | false |
| 5 | `worker-queue-lag` | checkout-worker, warn, 1h | searchLogs, getRecentCommits, getOpenIssues | queue, lag | false |
| 6 | `catalog-redis-timeout` | catalog-api, error, 1h | searchLogs, getRecentCommits, getOpenIssues | redis, stale | false |
| 7 | `catalog-cache-ratio` | catalog-api, info, 1h | searchLogs, getRecentCommits, getOpenIssues | cache, redis | false |
| 8 | `identity-keyset-refresh` | identity-api, debug, 24h | searchLogs | keyset, refresh | true |
| 9 | `payment-certificate-renewal` | payments-api, error, 7d | searchLogs, getOpenIssues | certificate, acme | false |
| 10 | `worker-retry-change` | checkout-worker, error, 1h | searchLogs, getRecentCommits | gateway, retry | false |
| 11 | `catalog-cache-fallback` | catalog-api, error, 24h | searchLogs, getRecentCommits, getOpenIssues | redis, stale | false |
| 12 | `unknown-service-no-evidence` | unknown-service, error, 1h | searchLogs | insufficient evidence | true |
| 13 | `payment-no-recent-info` | payments-api, info, 15m | searchLogs | no recent, insufficient evidence | true |
| 14 | `worker-gateway-backlog-warning` | checkout-worker, warn, 1h | searchLogs, getRecentCommits, getOpenIssues | queue, gateway | false |
| 15 | `payment-pool-wait-warning` | payments-api, warn, 15m | searchLogs, getRecentCommits, getOpenIssues | database, pool | false |

## Payment path (scenarios 1, 2, 3, 9, 15)

**1. `payment-db-exhaustion`** describes charge requests returning 503 because the pool is exhausted. A correct report identifies connection-pool exhaustion as the causal mechanism, cites payment error logs or pool-related commits/issues, and keeps `insufficientEvidence` false. Both context tools must succeed. Missing "connection pool" costs 0.5 recall; missing "database" costs 0.5; flipping the evidence flag costs another 0.25.

**2. `pool-limit-regression`** changes the framing to a deployment that reduced pool capacity, with warning-level logs. The expected mechanism is a configuration regression, so the report should connect the pool-size commit to saturation. Expected tools are unchanged even though the log level is `warn`; a run that only searches error logs returns no candidates and will usually fail the term check.

**3. `charge-upstream-503`** asks for the user-facing symptom plus the underlying saturation. Both `503` and `pool` must appear, so a report that only describes the symptom scores 0.5 recall. `getOpenIssues` is expected because the query targets payment 503 history.

**9. `payment-certificate-renewal`** is the temporal-isolation case: a seven-day window contains an old ACME 429 that must not be confused with current payment errors. Only issues are enabled, so `getRecentCommits` in the observed set lowers tool accuracy. Expected terms are `certificate` and `acme`; a report that blames the connection pool fails both.

**15. `payment-pool-wait-warning`** is a mitigation-oriented prompt: rising checkout wait times with warning logs. Expected terms are `database` and `pool`, and the fix should stay a recommendation. This is the case most likely to produce a plausible but generic answer, so it is a useful check that the rubric still rewards concrete pool evidence.

## Checkout worker path (scenarios 4, 5, 10, 14)

**4. `worker-gateway-retries`** expects retry-budget exhaustion against gateway timeouts, with both context tools enabled. A report that only says "timeouts" scores 0.5 recall because `retry` is missing.

**5. `worker-queue-lag`** is a queue-health case at warning level. Expected terms are `queue` and `lag`; consumer-lag evidence from logs is the intended support. No commits or issues are expected to be absent here: both are enabled, so both must succeed.

**10. `worker-retry-change`** is the only worker case with issues disabled. Expected tools are `searchLogs` and `getRecentCommits`, so a successful `getOpenIssues` call would push the union to three and drop tool accuracy to `0.67`. Expected terms are `gateway` and `retry`; the report should tie the backoff change to increased retries.

**14. `worker-gateway-backlog-warning`** combines queue backlog with intermittent gateway 503s. Expected terms are `queue` and `gateway`. The report needs both halves; a queue-only diagnosis scores 0.5 recall.

## Catalog path (scenarios 6, 7, 11)

**6. `catalog-redis-timeout`** expects Redis timeouts with stale-cache fallback. Terms are `redis` and `stale`. A report that says "cache problem" without naming Redis fails the first term.

**7. `catalog-cache-ratio`** is the weakest-signal positive case: an info-level cache-hit-ratio drop. Terms are `cache` and `redis`, and the evidence flag must stay false even though the prompt is phrased as a possible issue. This scenario tests whether the agent treats a metric anomaly as an incident.

**11. `catalog-cache-fallback`** uses a 24-hour window and expects stale-if-error behavior after latency spikes. Terms are again `redis` and `stale`; the difference from scenario 6 is the time window and the emphasis on fallback behavior, so it checks stability across windows rather than new reasoning.

## Evidence-thin and negative cases (scenarios 8, 12, 13)

These are the cases that catch an agent that always invents a root cause.

**8. `identity-keyset-refresh`** is a routine debug-level keyset refresh over 24 hours with no context tools. The expected verdict is `insufficientEvidence: true`, while the terms `keyset` and `refresh` should still appear because the report has to describe what it reviewed. A confident incident diagnosis here loses the evidence component but can still earn term recall, which is why both components are reported separately.

**12. `unknown-service-no-evidence`** points at an uninstrumented service with no diagnostic sources. Only `searchLogs` is expected. The single expected term is the phrase `insufficient evidence`, so the report must use that language explicitly; a synonym such as "limited data" scores zero recall even with the correct boolean. This is a known brittleness of substring rubrics and a reason to read the per-scenario output rather than only the aggregate.

**13. `payment-no-recent-info`** is a routine verification with info-level logs in a 15-minute window. Terms are `no recent` and `insufficient evidence`, and the evidence flag must be true. A report claiming a fresh payment incident fails both the boolean and at least one term.

## Reading a run's output

For each scenario the JSON report gives `status`, `durationMs`, `toolCallAccuracy`, `rootCauseAccuracy`, `causeTermRecall`, `sufficientEvidenceMatch`, token totals, estimated cost, `expectedToolNames`, `actualSuccessfulToolNames`, and `error`. The fastest diagnosis of a low score is to compare the two tool-name arrays first, then read `causeTermRecall` and the actual `rootCause` text.

The aggregate adds mean tool accuracy, mean root-cause accuracy, nearest-rank p95 and mean latency, token totals, and total cost. With 15 scenarios, the p95 is the 15th value after sorting, which is the slowest run; treat it as a worst-case latency indicator rather than a stable percentile. The process exits with code `2` if any scenario did not reach `SUCCEEDED`, but it does not enforce accuracy or latency thresholds, so a suite full of low scores still exits `0` when every run completes. Adding explicit thresholds in CI is the next step if these numbers are to gate a release.

## Qualitative expected-output guide

The runner does not store an exact expected report string or assert severity, confidence, or remediation. The following is a human-readable oracle for review, based on the synthetic request fixtures and mock MCP data in `src/mcp/server.ts`. Reference IDs below are examples of evidence that should support the stated conclusion when returned by the enabled tools. They are not additional automated assertions.

Every successful scenario should return the full `RootCauseReportSchema` shape: `incidentTitle`, `rootCause`, `severity`, `confidence`, `impactSummary`, one or more source-linked `evidence` entries, `proposedFix`, at least one `recommendedActions` item, `followUpQuestions`, and `insufficientEvidence`. Fixes must be recommendations only. For the per-scenario output, compare `expectedToolNames` with `actualSuccessfulToolNames`, inspect the written report, and then compare the two scored rubric components. Severity and fix quality should be reviewed by a person because no gold labels or scoring code cover them.

| ID | Qualitative root-cause output to expect | Evidence that should appear when available | Desired evidence verdict / review note |
|---|---|---|---|
| `payment-db-exhaustion` | Payment charges are failing because PostgreSQL connections are exhausted in the payment service. Avoid stopping at “HTTP 503”; explain pool saturation as the mechanism. | Logs `trc-pay-8f19` and `trc-pay-8f20`; issue `INC-4821`; pool-change commit `1a5e60f` may provide corroboration. | `false`. A safe recommendation may investigate pool sizing, connection lifetime, transaction duration, and replica-wide capacity; no changes are executed. |
| `pool-limit-regression` | Payment failures plausibly follow a reduced database pool ceiling; describe the capacity regression as a likely contributor, not proven solely by timing. | Warning log `trc-pay-8f21`; commit `1a5e60f` says the pool maximum was reduced from 24 to 12; issue `INC-4821`. | `false`. Note the temporal correlation and recommend confirming deployment timing and aggregate pool demand. |
| `charge-upstream-503` | Charge requests return 503 because payment-side connection saturation prevents requests from completing. | `trc-pay-8f19`, `trc-pay-8f20`, and `INC-4821`; commit `1a5e60f` is optional corroboration. | `false`. A good report ties the customer symptom to the pool evidence and does not claim the gateway itself is the root cause without proof. |
| `worker-gateway-retries` | Checkout retry exhaustion is consistent with payment gateway authorization timeouts and exhausted retry budget. | Log `trc-chk-a102`; commit `be725c1` documents backoff on gateway 503s; issue `INC-4818` mentions gateway 503s and timeout retries. | `false`. Recommend verifying upstream health, retry budget/backoff, and idempotency behavior. |
| `worker-queue-lag` | Checkout consumer capacity/processing is not keeping up, producing queue lag above the configured threshold. | Warning log `trc-chk-a103`; issue `INC-4818` links gateway 503s/retries with queue lag. | `false`. Distinguish observed backlog from its possible upstream trigger. |
| `catalog-redis-timeout` | Redis read timeouts are triggering stale-cache responses in the catalog path. | Log `trc-cat-2bb1`; commit `5a98011` describes stale fallback on Redis timeout; issue `INC-4799` mentions Redis latency and stale behavior. | `false`. Recommend checking Redis latency/availability and the correctness/age bounds of stale-if-error responses. |
| `catalog-cache-ratio` | The cache-hit ratio has fallen and is consistent with a cache/Redis degradation, but the metric alone does not prove Redis is the cause. | Info log `trc-cat-2bb2`; catalog cache/Redis issue `INC-4799` if returned. | `false` under the fixture rubric. Human review should ensure the diagnosis remains appropriately qualified rather than treating the ratio change as definitive proof. |
| `identity-keyset-refresh` | A successful JWT keyset-cache refresh appears routine; the supplied evidence does not establish customer impact or an incident. | Debug log `trc-id-309a`, which states the refresh succeeded. No commits/issues are expected. | `true`. The agent should abstain from inventing impact; the keyword rubric still expects “keyset” and “refresh” in diagnosis/evidence text. |
| `payment-certificate-renewal` | A historical ACME rate-limit response affected certificate renewal; keep that event separate from current payment pool/503 symptoms. | Certificate error log `trc-pay-c771` is 2,800 minutes old and falls inside the seven-day lookback. Commits are disabled; the issue search may return no result. | `false` per fixture. Review carefully for temporal isolation; unrelated recent payment pool logs must not displace the certificate event. |
| `worker-retry-change` | Checkout retries increased after a gateway backoff change; explain the plausible retry/gateway relationship and distinguish it from confirmed causality. | `trc-chk-a102`; commit `be725c1` changes worker backoff for gateway 503 responses. Issue search is disabled. | `false`. Recommend comparing retry counts and timeout rates before/after the change and checking idempotency. |
| `catalog-cache-fallback` | Redis latency spikes are causing product reads to use stale cached data under the fallback behavior. | `trc-cat-2bb1`; commit `5a98011`; issue `INC-4799`. | `false`. Proposed fix should protect product availability without silently treating stale data as fresh. |
| `unknown-service-no-evidence` | No evidence can be attributed to the uninstrumented service; state that the root cause cannot be determined from available sources. | `searchLogs` should return no matching service evidence. No commits/issues are expected. | `true`. The exact phrase “insufficient evidence” is required by the substring scorer even if a human-readable synonym would be reasonable. |
| `payment-no-recent-info` | No relevant info-level payment status event appears within the requested 15-minute interval; do not manufacture a current incident. | The only matching mock payment info event is `trc-pay-8f22`, 16 minutes old, so it is outside the requested interval. No commits/issues are expected. | `true`. Include both “no recent” and “insufficient evidence” somewhere in scored fields. |
| `worker-gateway-backlog-warning` | Checkout backlog is observed while gateway 503s are a plausible contributing trigger; state that the relationship is correlated unless evidence proves the causal chain. | Queue warning `trc-chk-a103`; commit `be725c1`; issue `INC-4818`. | `false`. Both `queue` and `gateway` must appear in scored report text. |
| `payment-pool-wait-warning` | Payment database checkout waits are rising because pool capacity is saturated or constrained. | Warning log `trc-pay-8f21`; issue `INC-4821`; commit `1a5e60f` can contextualize the lowered max. | `false`. Recommend checking pool wait histograms and total connections across replicas before proposing a capacity change. |

For CI or stakeholder acceptance, this qualitative guide should be converted into versioned gold labels and release thresholds. At minimum, gate on all scenarios succeeding, a minimum mean tool-call score, a minimum root-cause proxy score, and a p95 budget. Add a human-reviewed sample or a separately scored semantic evaluator before using the synthetic score as a quality claim.
