# Signing in

1. Open the clinic workspace.
2. Enter the email and password assigned to you and select **Sign in**.
3. If you've enrolled in two-factor authentication, enter a fresh six-digit authenticator code or an unused recovery code under **Two-factor verification**. If the five-minute challenge expires, start again with your email and password.
4. If your account requires MFA and isn't enrolled, complete [authenticator setup](Account#two-factor-authentication) before entering the workspace. Otherwise, use the sidebar to navigate. If an item or action is missing, check your [role](Roles-and-Permissions).

For a seeded local demo, select an account under **Demo clinic quick sign-in**. Each button signs in with the listed demo email and the default demo password, `demo1234`. If an account has been changed or deactivated, the shortcut may no longer work. Contact an Admin or practice manager for help with your staff account. See [Account](Account) to change your own password or sign out.

## Single Sign-On (OIDC)

When a clinic administrator enables [OIDC Single Sign-On](Team-and-Roles#oidc-single-sign-on), the sign-in screen shows a **Sign in with {provider}** button alongside email and password sign-in.

1. Select **Sign in with {provider}** to redirect to your clinic's identity provider.
2. After signing in at the provider, you return to the clinic workspace. Your identity must match a linked active staff account (or, if enabled by the clinic, auto-link on first sign-in using a verified email address).
3. If your staff account has local two-factor authentication enrolled and the provider's signed ID token does not assert MFA (`amr`), OpenVetClinic prompts for a local six-digit authenticator code or recovery code before opening the workspace.
4. If SSO fails or your account cannot be matched, the sign-in screen shows a safe error notice. Local email/password and TOTP sign-in remain available as a fallback even if the identity provider is unavailable.

![Staff sign-in and the demo role shortcuts](images/signing-in.jpg)
