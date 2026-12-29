# PR855 delta verification `5c81cc74` — status only, no changes to make

## Result

Read-only check of `5c81cc74d8fecae318aa33ed1969de5f5c44c742` against `25534693172e30b6a3eb193841f48397f8ee7ca1`.
Live project unchanged: HEAD `d35e355f3c164a82ba652da99a44373ed22eb9f7`, working tree clean.

One commit, exactly two files:

- `src/components/purchases/CardRemovalControls.tsx` (+2/-2)
- `src/components/purchases/CardRemovalControls.test.tsx` (+6/-3)

Backend, `_shared/subscription-self-service.ts` classifier and the health preflight manifest are not in the
commit, so they are unchanged.

## Requirement "no button during load or error" — satisfied

```text
if(!isLoading && !isFetching && !isError && (data==='monthly' || data==='unlinked')) return <>{children}</>;
return <p className="text-sm text-muted-foreground">{data==='installment' ? installmentCardNotice : unknownCardNotice}</p>;
```

The unlink button renders only when `isLoading`, `isFetching` and `isError` are all false and the cached kind is
`monthly` or `unlinked`. This covers initial load, a background refetch while cached data is displayed, and an
error with cached data. With no signed-in user the query is disabled, `data` stays undefined and the notice
paragraph renders — still no button.

## Tests

`beforeEach` resets the three flags. Three new cases hide a cached `monthly` card while each of `isLoading`,
`isFetching`, `isError` is true. The earlier installment / unknown / undefined and monthly / unlinked cases are
kept. The 40 target tests were not run locally; their result belongs to CI.

## Release gating

CI at `5c81cc74`: 8 success, 1 skipped, 7 in progress, 1 failure —
`Telegram funnel real PostgreSQL concurrency`, annotation "Docker pull failed with exit code 1"
(infrastructure, not code). The exact head is not green, so release stays blocked.

Unchanged cosmetic item: on first load with no cached data the paragraph still reads
"Тип подписки не определён".

## Nothing to execute

No code edits, no database access, no migration, no provider call, no deploy, no Publish.
