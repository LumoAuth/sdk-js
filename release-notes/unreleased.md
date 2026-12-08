# LumoAuth JavaScript SDK: unreleased changes

These changes are in the repository and not yet in a published version. They move
into the notes of the next release.

## Added

### Workload Authorization Grant (`@lumoauth/agent`, `@lumoauth/shared`, `@lumoauth/backend`, `@lumoauth/client`)

`agent.requestWorkloadGrant(audience)` asks LumoAuth for a grant that names the
agent at another authorization server, and
`agent.redeemWorkloadGrant(grant, resource, { tokenEndpoint })` presents it there
for an access token. The same calls are on `lumo.auth` (`AuthModule`):
`requestWorkloadGrant(subjectToken, audience)` and
`redeemWorkloadGrant(grant, resource)`.

New type `WorkloadGrant` (`grant`, `expiresIn`, `scope`, `audience`), the option
types `RequestWorkloadGrantOptions` and `RedeemWorkloadGrantOptions`, and the
constants `WORKLOAD_GRANT.TOKEN_TYPE`, `WORKLOAD_GRANT.ASSERTION_TYPE`,
`WORKLOAD_GRANT.GRANT_TYPE` and `WORKLOAD_GRANT.GRANT_PROFILE`. `@lumoauth/agent`,
`@lumoauth/backend` and `@lumoauth/client` export them too.

See [Workload Authorization Grant](../README.md#workload-authorization-grant-tokens-at-another-authorization-server)
in the README.
