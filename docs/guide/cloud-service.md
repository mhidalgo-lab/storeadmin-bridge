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

After `npm install -g storeadmin-bridge`, `storeadmin-bridge config claude-code` prints an entry for an integration: replace its address and its four values with these. For
several stores, see [the file](../reference/configuration.md#several-stores). Then run `storeadmin-bridge doctor` with the same settings.

## On the team server

An owner adds the store under **Stores** with the same address, and then one or both of these under **Credentials**. They fit only a store
on Adobe Commerce as a Cloud Service, and such a store takes no other kind. If `SAB_ALLOWED_STORE_DOMAINS` is set, it must include
`api.commerce.adobe.com`.

**Shared workspaces** use "Adobe, server to server": the credential of step 1.

**Personal workspaces**: each member signs in with their own Adobe ID, and the store applies their own role.

1. In the Adobe Developer Console, add an **OAuth Web App** credential to a project with the same API.
2. Register `<SAB_PUBLIC_URL>/account/adobe/callback` as its redirect address. It must be https. The panel shows the exact address.
3. Add its client id, client secret and organization id as "Adobe app". There is one for each store, and it signs in for nobody by itself.
4. Members open their workspace under **My workspaces**, then the store login, and choose **Sign in with Adobe ID**.

A member's token ends after a day at most, and then the tools say where to sign in again. Deleting the Adobe app stops new sign-ins, but
tokens that members already have work until they end. To stop somebody at once, take away their access or delete their store login.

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
| Adobe refused the client id or the client secret | Copy both again. A refused one is not sent again: restart the command line, or on the team server replace the credential or test it again |
| Adobe gives no token for this project | The project lacks the Commerce API or the product profile |
| The store does not accept the token that Adobe gave | The product profile is of another tenant, or the address names another one |
| Adobe refused this request for the organization or the role | Check the organization id, and the role in the admin of the store |

After a correction in the Adobe Developer Console, wait a minute: until then the server repeats the last answer.
