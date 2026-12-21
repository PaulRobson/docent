// The owner a local branch's review goes under. GitHub names allow only
// letters, digits and hyphens, so no PR's ref can clash with it.
export const LOCAL_OWNER = '_local';

export const isLocal = (owner: string) => owner === LOCAL_OWNER;
