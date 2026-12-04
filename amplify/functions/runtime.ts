/**
 * The Node.js runtime every portal Lambda runs on, set in one place.
 *
 * Pinned rather than left to Amplify's default, because the default is "the
 * oldest supported LTS" — which is the next one AWS retires. Left unset, the
 * functions sat on Node 22, and Lambda blocks updates to Node 22 functions
 * from 31 Aug 2027: past that date every deploy of the portal would fail.
 *
 * When AWS announces the end of this version, change it here and redeploy.
 * Amplify's own branch-linker function is not ours to set; it follows the
 * `@aws-amplify/backend` version.
 */
export const LAMBDA_NODE_RUNTIME = 24 as const;
