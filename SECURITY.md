# Security policy

Report vulnerabilities privately with
[GitHub private vulnerability reporting](https://github.com/mhidalgo-lab/storeadmin-bridge/security/advisories/new). Do
not open a public issue. Say what you found, how to reproduce it and what an attacker could do with it. You will get an
answer within 7 days.

Nothing is released yet. After the first release, only the latest version gets security fixes until 1.0.

In scope: the npm package, the container image, the release files and this repository. Examples: leaking a credential;
store text escaping the `<untrusted-data>` envelope; requests to hosts other than the configured stores; unbounded
requests, memory or output from one tool call.

Out of scope: Adobe Commerce and Magento themselves (report those to Adobe) and third-party modules.
