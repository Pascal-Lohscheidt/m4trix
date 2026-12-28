/** Your sign-in: who sent the request, from a session or a token that you have verified. */
export declare function userOf(request: Request | undefined): Promise<{ id: string } | undefined>;
