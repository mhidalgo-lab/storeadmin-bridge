---
"storeadmin-bridge": minor
---

Adobe Commerce as a Cloud Service, **experimental**: built from Adobe's documentation and not checked on a real tenant yet. Set the
address of the tenant and an OAuth Server-to-Server credential with `SAB_IMS_CLIENT_ID`, `SAB_IMS_CLIENT_SECRET` and
`SAB_IMS_ORG_ID`, or `ims` in the file. All packs work there except `content`, which Adobe does not offer over REST. An extension says
with `platforms` where it works; without it, only on self-managed stores. The address now decides the platform: `SAB_PLATFORM=saas`
with another address stops the start. Extensions may no longer read
`/V1/oauth2ac`, `/V1/system/config`, `/V1/webhooks`, `/V1/eventing` and `/V1/oope_...`, which can hold keys.
