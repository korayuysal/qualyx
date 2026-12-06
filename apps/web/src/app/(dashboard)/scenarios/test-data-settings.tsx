'use client';

export function TestDataSettings({
  testDataEnabled,
  onTestDataChange,
  paymentTestMode,
  onPaymentTestModeChange,
}: {
  testDataEnabled: boolean;
  onTestDataChange: (value: boolean) => void;
  paymentTestMode: boolean;
  onPaymentTestModeChange: (value: boolean) => void;
}) {
  return (
    <div className="space-y-3 rounded-lg border border-gray-800 bg-gray-950/60 p-4">
      <span className="text-sm font-medium text-gray-200">Test Data &amp; Payments</span>
      <label className="flex items-start gap-2 text-sm text-gray-300">
        <input
          type="checkbox"
          checked={testDataEnabled}
          onChange={(e) => onTestDataChange(e.target.checked)}
          className="mt-0.5 rounded border-gray-700 bg-gray-950"
        />
        <span>
          Generate fake customer and traveler data (names, emails, phones, addresses, birth dates, passports)
          for checkout, booking and sign-up forms. New data each run, shown in the run report. Emails go to the
          Mailosaur inbox when one is connected.
        </span>
      </label>
      <label className="flex items-start gap-2 text-sm text-gray-300">
        <input
          type="checkbox"
          checked={paymentTestMode}
          onChange={(e) => onPaymentTestModeChange(e.target.checked)}
          className="mt-0.5 rounded border-gray-700 bg-gray-950"
        />
        <span>
          This site&apos;s payments run in test/sandbox mode: allow completing payments with published test cards.
          <span className="block text-xs text-gray-500">
            Leave off for live sites: the test then stops before the final pay button.
          </span>
        </span>
      </label>
    </div>
  );
}
