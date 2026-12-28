export let sent = 0
export let fail = false
export const resetSmtp = (shouldFail = false) => { sent = 0; fail = shouldFail }
export const sendViaYandexSmtp = async (..._args: any[]) => { if (fail) throw new Error('transport unavailable'); sent++ }
