# The panel

The team server has a panel in the browser when it has a sign-in provider. How to turn that on:
[on your own server](self-hosting.md#sign-in-and-the-panel) or [on Cloudflare](cloudflare.md#sign-in-and-the-panel).
Everything an owner or admin does here can also be done with the `admin` commands, which are the way back in when sign-in
does not work. storeadmin-bridge is unofficial and not affiliated with Adobe.

## For everybody

Open the address of the server and sign in with the email address you were invited with.

- **My workspaces** lists what you were given access to. Open one to connect a client: name the device, make a token and copy
  the setup for your client. **The token is shown once.** Make one for each device.
- **Sign in to the store**, in a workspace that asks for it: the four values of an integration, a bearer token, or your admin
  user of the store. For an admin user, enter the password and, if the store asks for one, the code of Google Authenticator. Both
  are sent to the store once and not kept. The store decides how long that lasts, by default one hour. Then your assistant says
  that you must sign in again, and where.
- **Approvals** lists the changes your assistant proposed and that wait for you. Nothing is sent to the store until you approve
  it. Read the whole change and the store it goes to, and approve only what you asked for yourself. Approving needs a sign-in of
  the last ten minutes, declining does not. Then go back to your assistant and tell it. Nobody else can see or approve yours.
- **My devices** revokes a token or an app you approved ([Apps with OAuth](connect-apps.md)). It stops working with the next request.
- **My sessions** shows where you are signed in, and ends a session you do not know.

A session ends after 30 minutes without use, and after 12 hours in any case. Changes that matter most ask you to sign in again when
your sign-in is older than ten minutes.

## For owners and admins

| Screen | Owner | Admin |
|---|---|---|
| Stores, Credentials | Adds, tests, replaces and deletes | Sees them, never a secret |
| Workspaces | Makes them, chooses the credential, switches customer data and changes to the store on | Changes name, packs and extensions, sees what each adds to the tool list, deletes, switches changes off |
| Extensions | Installs and removes | Sees what is installed |
| Access of a person | All of it, with customer data, changes and store limits | Packs and extensions, within what the owner allows; switches customer data and changes off |
| People | Everybody | Members only |
| Apps | Disables and enables them, lets apps register themselves | Sees them |
| Tokens, Audit | All | Those of members; the whole log |

**A new project, from nothing:** Stores, then Credentials, then Workspaces: choose the packs. Then People: add each person with
the address they sign in with. Then open the workspace and give each of them access.

### Install an extension

1. **Extensions**: upload the file or paste the text. Nothing is stored yet.
2. **Read the review.** It shows each tool with the description your assistant will read, each address of the store it asks,
   which fields hold customer data, and what differs from the version you have. Hidden characters are written out. A description
   that gives your assistant orders is a reason to stop.
3. **Install.** Exactly the text you reviewed is stored.
4. Open a **workspace** and turn the extension on. The preview shows what changes
   against the version that is on. Nobody has its tools yet.
5. Give it to people in their **access**.

A new version changes nothing until you move a workspace to it, and the version before stays there to go back to.

### Quotas

On a workspace page, set how many tool calls and requests to the store each person may use in a day and a month; on the page of one
access, override or lift them. Only an owner can loosen a
quota, of a workspace or of a person. **Usage** shows what each has used. How they count: [self-hosting](self-hosting.md#quotas).

### Changes to the store

With `SAB_WRITES=true` on the server, an owner switches "Allow changes to the store" on in a workspace and "May propose changes" in
the access of a person. A workspace that can write is marked in the list. An extension has its own button, "Allow its changes".
How it all fits: [self-hosting](self-hosting.md#changes-to-the-store).

### Links to the Admin

An owner can put the "Address of the Admin" into a workspace. Answers then link to orders, products and other records there
([which, and the secret key](../reference/configuration.md#links-to-the-admin)). Changing it needs a recent sign-in.

### Personal workspaces

Choose "personal" when you make a workspace and everybody uses their own login of the store, so the store applies their own
permissions. It cannot be changed later. Admins see who has added a login and can delete it, but not what it is, and nobody can make a
token for somebody else there.

For a store on Adobe Commerce as a Cloud Service (experimental) people sign in with their Adobe ID instead, once an owner has added the
Adobe app of the store: [how to set it up](cloud-service.md#on-the-team-server).

## When something does not work

| What you see | What to do |
|---|---|
| "Sign-in was not completed" | The page never says why. Ask an owner: the address may not be invited, or somebody may be disabled. The log line `sign-in refused` has the reason |
| Somebody has a new account at the provider | People, then remove their sign-in. The next one binds again by address |
| It asks to sign in again and again | The provider does not say when you signed in. Use another one, or the command line |
| "This form is no longer valid" | You signed in again in another tab. Load the page again |
| The store refuses your login | Check it before the next try. Stores lock an account after a few wrong ones, and this server stops after five in 15 minutes |
| "This way back from Adobe does not belong to a sign-in you began here" | It took more than ten minutes, was used already, or you signed in to this server again meanwhile. Start again from your store login |
| "This store has no Adobe app to sign in with" | An owner adds one under Credentials |
| "Too many failed attempts" | Wait a minute. People behind the same address share this limit |
