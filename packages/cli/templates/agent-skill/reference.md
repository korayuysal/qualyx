# qualyx.yml reference

The CLI looks for `qualyx.yml`, `qualyx.yaml`, `.qualyx.yml` or `.qualyx.yaml` in the current directory, or takes
`--config <path>`. Any string can use `${ENV_VAR}`; it is replaced from the environment when the file is loaded.

```yaml
organization:
  name: Acme                       # required
  defaults:
    timeout: 30000                 # ms per test
    retries: 2                     # 0 to 5
    headless: true

apps:
  - name: web                      # required, used by --app
    url: https://acme.test         # required, http(s)
    locale: en                     # optional: language the UI is in
    environments:                  # optional: names for --environment
      staging: https://staging.acme.test
    auth:                          # optional
      type: form-login             # form-login | basic | bearer | cookie | none
      login_url: https://acme.test/login
      credentials:
        email: ${TEST_USER_EMAIL}
        password: ${TEST_USER_PASSWORD}
    screenshots:
      on_failure: true
      on_success: false
      each_step: false
    setup:                         # optional: steps run before each rule
      - Log in with the test user
    payment_test_mode: false       # true only if payments run in sandbox mode; otherwise
                                   # the agent stops before the final pay button
    rules:                         # at least one
      - id: checkout-with-card     # required, unique in the app
        name: Checkout with a saved card
        severity: critical         # critical | high | medium (default) | low
        timeout: 60000             # optional, overrides the default
        skip_setup: false          # true to skip the app's setup steps
        schedule: "0 7 * * 1-5"    # optional cron, used by `qualyx schedule`
        generate_test_data: true   # fake customer/traveller data for forms
        steps:                     # at least one; a string or an object
          - Open the product page for "Blue Mug"
          - Click "Add to cart"
          - action: Apply the coupon SAVE10
            hint: The coupon field is collapsed under "Have a code?"
            caution: Do not click "Remove all"
          - Pay with the saved card
        validations:
          - The order confirmation page shows an order number
          - The total includes the 10% discount
```

Optional top-level blocks:

- `notifications`: `slack` (`webhook_url`), `teams` (`webhook_url`), `email` (SMTP or Cloudflare, `from`, `to`),
  `telegram` (`bot_token`, `chat_id`), `sms` (Twilio or webhook, `to`), `mailosaur`. Each has `on_failure`
  and `on_success` flags.
- `integrations`: `jira` (`base_url`, `email`, `api_token`, `project_key`) files a bug for each failed test;
  `mailosaur` (`api_key`, `server_id`) gives tests an inbox to check emails.

Keep tokens and passwords in `${ENV_VAR}`, never in the file.
