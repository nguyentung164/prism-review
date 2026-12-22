# AST rule controls

Synthetic Angular code with a rule label on each defective line. Every unlabelled line is a clean control for the 11 scored rules.
Run with `pnpm bench:ast`.

| Set | Run | Correct reports | Found | Notes |
|---|---|---:|---:|---|
| v1 | first | 24 of 26 | 24 of 24 | Two false alarms and one wrong severity. Used to fix the engine. |
| v1 | current | 24 of 24 | 24 of 24 | No longer independent. |
| v2 | first | 25 of 25 | 25 of 26 | Written after the v1 fixes. The one miss was a wrong label. |
| v2 | current | 25 of 25 | 25 of 25 | `BoardComponent.bio` now receives outside data, as the label assumed. |

The v2 label marked `[outerHTML]="bio"` as unsafe while `bio` was only ever an empty string, so the engine was right to skip it.
The engine was not changed for v2. `v2-first.json` keeps the original score.

One v1 label changed later: `route.queryParams.subscribe` was labelled critical, but Angular disposes `ActivatedRoute` together with the
routed component, so it is a remark and not a leak. The label is now medium.
Two v2 labels changed for the same reason. `form.valueChanges` on a form the component builds itself is collected with the component
(critical to medium), and `colour(id)` only compares a string length, so it is now a clean control. These edits followed engine changes,
so the current scores show that nothing regressed and are not independent evidence.

The author of the engine fixes also wrote these labels. They are not a substitute for reviewed pull requests.
