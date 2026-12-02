# Security policy

## Status: pre-release

sagebrush-gpu is **pre-release**. Nothing is released, and it has **no paying users**.

## Known security issues are tracked in public

We track known security issues in this public repository, openly and in full detail. They're labelled:

- [`security-debt`](https://github.com/sagemathinc/sagebrush-gpu/issues?q=label%3Asecurity-debt): a known weakness, deferred with the security reviewer's agreement;
- [`block-paid-launch`](https://github.com/sagemathinc/sagebrush-gpu/issues?q=label%3Ablock-paid-launch): must be fixed before anyone pays for the service.

**Nothing ships to paying customers while any `block-paid-launch` issue is open.**

Some findings are never deferred, and get fixed before their pull request merges:

- wrong numbers or data loss on the change's main path;
- exposure of credentials or secrets;
- anything exploitable in the current setting.

## What we protect

A machine (pod or VM) that we provision for a user belongs to that user, who may see and change everything on it. One user per machine is permanent: machines are never shared. Collaboration goes through sharing and pull requests, not shared machines. Isolation between machines is left to the provider.

What we protect is off the machine:

- **Other users' data:** storage credentials are scoped server-side, per member.
- **Provider keys:** an org- or account-wide provider key never reaches a machine. A key scoped to that machine alone would be acceptable under this model, but today the machine's admission check is stricter: the member is admitted only after the provider's injected pod key (RUNPOD_API_KEY) is confirmed gone from the agent's environment and from the files where the provider writes it.
- **The control plane:** a machine's token acts only as that machine.
- **Spend:** limits are enforced in control, never on the machine.
- **The correctness of users' data.**

## Reporting a new issue privately

Please report a new vulnerability **privately**, through [GitHub's private vulnerability reporting](https://github.com/sagemathinc/sagebrush-gpu/security/advisories/new) for this repository. Include what you found, how to reproduce it, and what it lets someone do.

After triage, we may track it in the open under the labels above.

## This policy will change

This policy will be revised before sagebrush-gpu has paying customers.
