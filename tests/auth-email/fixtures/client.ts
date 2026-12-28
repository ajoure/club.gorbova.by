let client: any
export const useClient = (value: unknown) => { client = value }
export const createClient = (..._args: any[]) => client
