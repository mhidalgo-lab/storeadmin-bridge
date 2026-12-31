# Adobe Commerce as a Cloud Service

**Experimental.** Unofficial and not affiliated with Adobe. This was built from Adobe's documentation; nobody has checked it on a real
tenant yet. Please [report](https://github.com/mhidalgo-lab/storeadmin-bridge/issues) what works and what does not, without names,
addresses or data of your store.

## 1. Create the credential

In the [Adobe Developer Console](https://developer.adobe.com/console), with the rights of a developer or administrator of your organization:

1. Create a project and add the API of Adobe Commerce as a Cloud Service.
2. Choose **OAuth Server-to-Server** and the product profile of your tenant.
3. Copy the client id, the client secret and the organization id, which ends in `@AdobeOrg`.

The [Adobe guide](https://developer.adobe.com/commerce/webapi/rest/authentication/server-to-server) shows each step. What the credential may
read depends on its role in the store: give it the [permissions of the packs you use](getting-started.md#1-create-an-integration-in-the-store),
not all of them.

## 2. Set it

| Variable | Value |
|---|---|
| `SAB_URL` | `https://<server>.api.commerce.adobe.com/<tenant id>`: the REST address of the tenant, without `/V1` |
| `SAB_IMS_CLIENT_ID` | Client id |
| `SAB_IMS_CLIENT_SECRET` | Client secret |
| `SAB_IMS_ORG_ID` | Organization id |

`npx -y storeadmin-bridge config claude-code` prints an entry for an integration: replace its address and its four values with these. For
several stores, see [the file](../reference/configuration.md#several-stores). Then run `npx -y storeadmin-bridge doctor` with the same settings.

## What is different

- **CMS pages and blocks** cannot be read: Adobe has no REST service for them. The pack `content` is not offered.
- **`diagnose_product`** does not say what a shopper sees, only what the settings say.
- **Extensions** for PHP modules do not apply. One for an endpoint of your tenant needs `platforms: [saas]`, and `extension init` cannot
  draft it.
- The version of the store is not shown, and the endpoints it allows are not known in advance: a tool without permission says so when it
  is used.

## When it does not work

| It says | What to do |
|---|---|
| Adobe refused the client id or the client secret | Copy both again. A refused one is not sent again until the server restarts |
| Adobe gives no token for this project | The project lacks the Commerce API or the product profile |
| The store does not accept the token that Adobe gave | The product profile is of another tenant, or the address names another one |
| Adobe refused this request for the organization or the role | Check the organization id, and the role in the admin of the store |

After a correction in the Adobe Developer Console, wait a minute: until then the server repeats the last answer.
