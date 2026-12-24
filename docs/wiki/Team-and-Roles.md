# Team & roles

Admins and practice managers can open **Team & roles** to review the staff directory and role permissions matrix.

- Add a staff member with a name, unique email, role, and initial password.
- Edit an existing member to update their details, change the role, reset the password, or activate/deactivate the account. Resetting the password or deactivating the account ends that staff member's existing sessions.
- Only Admins can manage Admin accounts or assign the Admin role. You cannot deactivate your own account while signed in, or deactivate or demote the last active Admin.

See [Roles and permissions](Roles-and-Permissions) for the capabilities that come with each role.

In the permissions matrix and staff grants, look under **Reporting** for financial, operational, and clinical report access and the separate export/scheduling permission. Daily appointment metrics use the appointment read permission; daily revenue uses financial report access.

In the clinical group, **Manage clinical templates**, **Assign and complete staff tasks**, and **Export clinical records for sharing** control separate capabilities. A staff member can have task access without permission to read visit notes; record export also requires clinical read access.

## Staff MFA policy and reset

The **MFA** column in **Staff directory** shows whether each account is enrolled and whether enrollment is required. With `staff.manage` and permission to manage the target account, use **Require MFA** to block workspace access until that staff member enrolls. **Make MFA optional** changes the policy without turning off an enrolled authenticator.

If someone loses both their authenticator and recovery codes, verify their identity before choosing **Reset MFA**. It clears their authenticator, recovery codes, and pending sign-in challenges and signs them out of all sessions. The requirement stays in place; a staff member with required MFA must enroll again after signing in with their password. Both policy changes and resets are audited.

## OIDC Single Sign-On

Open **Team & roles → OIDC Single Sign-On** to configure an optional bring-your-own OpenID Connect provider for staff sign-in.

- **Viewing and testing:** Staff with `staff.manage` can view the saved settings, see the read-only **Callback URL** to register with the identity provider, and run **Test Discovery** to verify `.well-known/openid-configuration` over HTTPS.
- **Saving provider settings:** Only the **Admin** role can save or enable provider settings (`Provider name`, `Issuer URL`, `Client ID`, optional `Client secret` encrypted at rest with AES-256-GCM, `Scopes` including `openid`, `Enable single sign-on`, `Auto-link by verified email`, and `Clear saved client secret`). Run **Test Discovery** before enabling SSO.
- **Staff identity links:** Once an issuer URL is saved, staff with `staff.manage` (who are permitted to manage the target staff role) can link or unlink each staff member's provider **OIDC subject** (`sub`) under **Staff identity links**. Unlinking removes the mapping and invalidates any pending MFA challenges for that account.
- **Security guidance:** Require MFA in your identity provider for SSO users. Enable **Auto-link by verified email** only if the provider verifies and controls staff email addresses; otherwise leave it off and link staff manually by subject. Local password and TOTP sign-in remain available if the provider is down. See [OIDC deployment configuration](Admin-Deployment#configure-staff-oidc-single-sign-on).

## Credentials and skills

In **Team & roles → Staff directory**, select the credential count in a staff member's **Credentials & skills** column. With staff management access, choose **Add credential** to record a license, DEA registration, continuing education (CE), or certification. Enter a title and, as applicable, the credential number, issuing authority, issue and expiry dates, and notes. You can edit or remove records from the same dialog. Enter comma-separated **Skill tags** and choose **Save skills** to replace the list. Tags are normalized and duplicates are removed.

**Credential expiry alerts** in **Team & roles** and **Staff roster** show expired credentials and those expiring within 60 days, using the clinic's date. Alerts cover active staff with an expiry date and are shown in the app, not sent by email or SMS. Staff without directory read access see their own alerts; authorized directory readers see alerts for the location. See [Staff roster](Schedule#staff-roster) for schedule requests and the time clock.
