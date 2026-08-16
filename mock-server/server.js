const express = require('express');
const app = express();
app.use(express.json());

// --- In-memory mock "database" -------------------------------------------
const ACCOUNTS = {
  'ACC-88392': {
    customer_name: 'Rahul Sharma',
    loan_type: 'Personal Loan',
    overdue_amount: 8499,
    days_past_due: 12,
    valid_codes: ['1234', '1995'], // mock PAN-suffix / birth-year
    phone_masked: '+91-98XXXXXX21',
  },
};

const CALL_LOG = []; // dispositions, PTPs, escalations land here for the demo

function maskName(name) {
  const parts = name.split(' ');
  return parts.map((p, i) => (i === 0 ? p : p[0] + '*'.repeat(Math.max(p.length - 1, 1)))).join(' ');
}

// --- Vapi webhook entrypoint ----------------------------------------------
app.post('/webhook', (req, res) => {
  const { message } = req.body || {};

  if (!message || message.type !== 'tool-calls') {
    // Non-tool-call Vapi events (status updates, end-of-call-report, etc.)
    if (message?.type === 'end-of-call-report') {
      console.log(`[Call Ended] duration=${message.durationSeconds}s reason=${message.endedReason}`);
    }
    return res.status(200).json({ status: 'acknowledged' });
  }

  const results = message.toolCalls.map((toolCall) => {
    const { name, arguments: rawArgs } = toolCall.function;
    const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
    console.log(`[Tool Call] ${name}`, args);

    let result;
    switch (name) {
      case 'get_account_details': {
        const acct = ACCOUNTS[args.account_id];
        result = acct
          ? {
              found: true,
              account_id: args.account_id,
              customer_name_masked: maskName(acct.customer_name),
              loan_type: acct.loan_type,
              overdue_amount: acct.overdue_amount,
              days_past_due: acct.days_past_due,
            }
          : { found: false, message: 'Unknown account_id' };
        break;
      }

      case 'verify_customer': {
        const acct = ACCOUNTS[args.account_id];
        const ok = !!acct && acct.valid_codes.includes(String(args.verification_code).trim());
        result = ok
          ? { verified: true, message: 'Identity verified successfully.' }
          : { verified: false, message: 'Verification failed — code did not match.' };
        break;
      }

      case 'log_promise_to_pay': {
        const ptpId = `PTP-${Math.floor(1000 + Math.random() * 9000)}`;
        CALL_LOG.push({ type: 'PTP', account_id: args.account_id, ptp_id: ptpId, ...args, ts: new Date().toISOString() });
        result = { success: true, ptp_id: ptpId, confirmed_date: args.ptp_date, amount: args.amount };
        break;
      }

      case 'send_payment_link': {
        result = {
          success: true,
          message: `Mock payment link sent via ${args.channel} to registered number.`,
          link: `https://pay.kapturefinance.mock/${args.account_id}`,
        };
        break;
      }

      case 'escalate_to_agent': {
        CALL_LOG.push({ type: 'ESCALATION', ...args, ts: new Date().toISOString() });
        result = { success: true, queued: true, reason: args.reason, message: 'Handed off to human agent queue.' };
        break;
      }

      case 'mark_disposition': {
        CALL_LOG.push({ type: 'DISPOSITION', ...args, ts: new Date().toISOString() });
        result = { success: true, disposition_logged: args.status, timestamp: new Date().toISOString() };
        break;
      }

      default:
        result = { success: false, message: `Unknown function: ${name}` };
    }

    return { toolCallId: toolCall.id, result: JSON.stringify(result) };
  });

  return res.status(200).json({ results });
});

// Simple endpoint to eyeball logged call outcomes during the demo
app.get('/calls', (_req, res) => res.status(200).json(CALL_LOG));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Kapture mock collections webhook server on :${PORT}`));
