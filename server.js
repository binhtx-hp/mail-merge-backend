import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import { ethers } from 'ethers';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 4000;

// Supabase config
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// PayOS config
const PAYOS_CLIENT_ID = process.env.PAYOS_CLIENT_ID || '';
const PAYOS_API_KEY = process.env.PAYOS_API_KEY || '';
const PAYOS_CHECKSUM_KEY = process.env.PAYOS_CHECKSUM_KEY || '';
const PAYOS_API_URL = 'https://api-merchant.payos.vn/v2/payment-requests';

// BSC RPC for Crypto
const BSC_RPC_URL = "https://bsc-dataseed.binance.org/";
const REQUIRED_USDT_ADDR = "0x55d398326f99059ff775485246999027b3197955".toLowerCase();
const VERIFY_WALLET = "0xa67926d3d933e4d40236ca122efc4cf9f8c9b650".toLowerCase();

// Utils
function createSignature(data, key) {
  return crypto.createHmac("sha256", key).update(data).digest("hex");
}

function verifySignature(data, signature, key) {
  const computed = crypto.createHmac("sha256", key).update(data).digest("hex");
  return computed === signature;
}

// Middleware
app.use(cors());
// Need raw body for Paypal or just JSON? Paypal webhook uses JSON
app.use(express.json());

// ============================================================================
// HEALTH CHECK
// ============================================================================
app.get('/api/health', (req, res) => {
  res.json({ success: true, message: 'Server is running', time: new Date() });
});

// ============================================================================
// 1. LICENSE STATUS
// ============================================================================
app.post('/api/license-status', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ valid: false, error: 'Email is required' });

  try {
    const { data: license, error } = await supabase
      .from('licenses')
      .select('*')
      .ilike('activated_by', email.trim())
      .order("expires_at", { ascending: false }).limit(1).maybeSingle();

    if (error && error.code !== 'PGRST116') {
      console.error("License check error:", error);
      return res.status(500).json({ valid: false, error: 'Database check failed' });
    }

    const now = new Date();

    if (!license) {
      // NEW USER -> Auto generate 24h trial mode or just return inactive
      // Supabase Edge Function previously might have handled trial creation or returned false.
      // I'll return false to let the client handle it if needed.
      return res.json({ valid: false, error: 'No license found for this email' });
    }

    const expiresAt = new Date(license.expires_at);
    if (expiresAt > now) {
      return res.json({ valid: true, expires_at: license.expires_at });
    } else {
      return res.json({ valid: false, error: 'Your trial or subscription has expired.' });
    }
  } catch (err) {
    console.error("License status error:", err);
    return res.status(500).json({ valid: false, error: 'Server error' });
  }
});

// ============================================================================
// 2. CHECKOUT (PAYPAL SUBSCRIPTION) - Creates order code 
// ============================================================================
app.post('/api/checkout', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Missing email' });
  // Could map traditional checkout logic here if needed, but client directly opens PayPal dialog usually.
  res.json({ success: true, message: 'Ready for checkout' });
});

// ============================================================================
// 3. PAYPAL WEBHOOK
// ============================================================================
app.post('/api/paypal-webhook', async (req, res) => {
  try {
    const body = req.body;
    const eventType = body.event_type;
    const resource = body.resource;
    
    console.log(`Received PayPal Webhook: ${eventType}`);

    if (eventType === 'BILLING.SUBSCRIPTION.CREATED' || eventType === 'PAYMENT.SALE.COMPLETED') {
      const customId = resource?.custom_id;
      if (!customId) {
        console.error('No custom_id (email) provided in PayPal resource.');
        return res.status(200).send('Handled without custom_id');
      }

      console.log(`Processing PayPal payment for email: ${customId}`);

      const { data: currentLicense, error: fetchError } = await supabase
        .from('licenses')
        .select('*')
        .eq('activated_by', customId)
        .single();
      
      const now = new Date();
      let newExpiresAt;

      if (currentLicense && currentLicense.expires_at) {
        const currentExp = new Date(currentLicense.expires_at);
        const baseDate = currentExp > now ? currentExp : now;
        baseDate.setMonth(baseDate.getMonth() + 1);
        newExpiresAt = baseDate;
        
        await supabase.from('licenses').update({ expires_at: newExpiresAt.toISOString() }).eq('activated_by', customId);
      } else {
        newExpiresAt = new Date();
        newExpiresAt.setMonth(newExpiresAt.getMonth() + 2); // buy 1 get 1 free
        const newKey = Math.random().toString(36).substring(2) + Math.random().toString(36).substring(2);
        
        await supabase.from('licenses').insert({
          key: newKey,
          activated_by: customId,
          activated_at: now.toISOString(),
          expires_at: newExpiresAt.toISOString()
        });
      }
      console.log(`Successfully extended license for ${customId} until ${newExpiresAt.toISOString()}`);
    }
    
    return res.status(200).json({ status: 'success' });
  } catch (error) {
    console.error('Unhandled paypal webhook error:', error);
    return res.status(500).send('Internal Server Error');
  }
});

// ============================================================================
// 4. PAYOS CREATE LINK
// ============================================================================
app.post('/api/payos-create-link', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: "Missing email" });

    const now = new Date();
    const datePrefix = `${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
    const randomSuffix = Math.floor(1000 + Math.random() * 9000);
    const orderCode = parseInt(`${datePrefix}${randomSuffix}`);

    const amount = 25000;
    const description = `MAILMERGE`;
    const cancelUrl = "https://binhtx-hp.github.io/mail-merge-website/checkout.html?payos=cancelled";
    const returnUrl = "https://binhtx-hp.github.io/mail-merge-website/checkout.html?payos=success";

    const { error: insertError } = await supabase.from("payos_orders").insert({ 
      order_code: orderCode, email: email, status: "PENDING" 
    });

    if (insertError) {
      console.error("DB insert error:", insertError);
      return res.status(500).json({ error: "Failed to create order in DB" });
    }

    const signatureRaw = `amount=${amount}&cancelUrl=${cancelUrl}&description=${description}&orderCode=${orderCode}&returnUrl=${returnUrl}`;
    const signature = createSignature(signatureRaw, PAYOS_CHECKSUM_KEY);

    const payosResponse = await fetch(PAYOS_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-client-id": PAYOS_CLIENT_ID,
        "x-api-key": PAYOS_API_KEY,
      },
      body: JSON.stringify({ orderCode, amount, description, cancelUrl, returnUrl, signature }),
    });

    const payosResult = await payosResponse.json();

    if (payosResult.code !== "00" || !payosResult.data?.checkoutUrl) {
      console.error("PayOS API error:", payosResult);
      return res.status(500).json({ error: "PayOS failed to create link", detail: payosResult });
    }

    return res.status(200).json({ checkoutUrl: payosResult.data.checkoutUrl, orderCode });
  } catch (err) {
    console.error("Unhandled payos-create-link error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ============================================================================
// 5. PAYOS WEBHOOK
// ============================================================================
app.post('/api/payos-webhook', async (req, res) => {
  try {
    const body = req.body;
    console.log("PayOS Webhook received:", JSON.stringify(body));

    const { code, data, signature } = body;
    if (code !== "00") {
      return res.status(200).json({ success: true, message: "Ignored non-00 code" });
    }

    const sortedKeys = Object.keys(data).sort();
    const signatureRaw = sortedKeys.map((key) => `${key}=${data[key]}`).join("&");
    
    if (!verifySignature(signatureRaw, signature, PAYOS_CHECKSUM_KEY)) {
      console.error("Invalid PayOS webhook signature!");
      return res.status(401).json({ error: "Invalid signature" });
    }

    const orderCode = data.orderCode;
    console.log(`Verified payment for orderCode: ${orderCode}`);

    const { data: orderData, error: fetchError } = await supabase
      .from("payos_orders")
      .select("email")
      .eq("order_code", orderCode)
      .single();

    if (fetchError || !orderData) {
      console.error("Order not found:", orderCode);
      return res.status(404).json({ error: "Order not found" });
    }

    const email = orderData.email;
    await supabase.from("payos_orders").update({ status: "PAID" }).eq("order_code", orderCode);

    // Grant license (same as Paypal)
    const { data: currentLicense } = await supabase.from("licenses").select("*").eq("activated_by", email).single();
    const now = new Date();
    let newExpiresAt;

    if (currentLicense && currentLicense.expires_at) {
      const currentExp = new Date(currentLicense.expires_at);
      const baseDate = currentExp > now ? currentExp : now;
      baseDate.setMonth(baseDate.getMonth() + 1);
      newExpiresAt = baseDate;
      await supabase.from("licenses").update({ expires_at: newExpiresAt.toISOString() }).eq("activated_by", email);
    } else {
      newExpiresAt = new Date();
      newExpiresAt.setMonth(newExpiresAt.getMonth() + 2);
      const newKey = Math.random().toString(36).substring(2) + Math.random().toString(36).substring(2);
      await supabase.from("licenses").insert({
        key: newKey, activated_by: email, activated_at: now.toISOString(), expires_at: newExpiresAt.toISOString()
      });
    }

    console.log(`Successfully extended license for ${email} from PayOS`);
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("Unhandled payos-webhook error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ============================================================================
// 6. PAYOS VERIFY
// ============================================================================
app.post('/api/payos-verify', async (req, res) => {
  try {
    const { orderCode } = req.body;
    if (!orderCode) return res.status(400).json({ error: "Missing orderCode" });

    const payosRes = await fetch(`https://api-merchant.payos.vn/v2/payment-requests/${orderCode}`, {
      method: "GET",
      headers: { "x-client-id": PAYOS_CLIENT_ID, "x-api-key": PAYOS_API_KEY },
    });
    const payosResult = await payosRes.json();

    if (payosResult.code !== "00" || !payosResult.data || payosResult.data.status !== "PAID") {
      return res.status(200).json({ paid: false, status: payosResult.data?.status || "PENDING" });
    }

    // Payment is verified
    const { data: orderInfo } = await supabase.from("payos_orders").select("*").eq("order_code", orderCode).single();
    if (!orderInfo) return res.status(404).json({ error: "Order not found in DB" });
    if (orderInfo.status === "PAID") {
      return res.status(200).json({ paid: true, already_processed: true });
    }

    // Process if it wasn't triggered by webhook first
    const email = orderInfo.email;
    await supabase.from("payos_orders").update({ status: "PAID" }).eq("order_code", orderCode);
    const { data: cl } = await supabase.from("licenses").select("*").eq("activated_by", email).single();
    let newExpiresAt = new Date();
    
    if (cl && cl.expires_at) {
      let currentExp = new Date(cl.expires_at);
      newExpiresAt = currentExp > newExpiresAt ? currentExp : newExpiresAt;
      newExpiresAt.setMonth(newExpiresAt.getMonth() + 1);
      await supabase.from("licenses").update({ expires_at: newExpiresAt.toISOString() }).eq("activated_by", email);
    } else {
      newExpiresAt.setMonth(newExpiresAt.getMonth() + 2);
      await supabase.from("licenses").insert({
        key: 'KEY-' + Math.floor(Math.random()*1000000), activated_by: email, activated_at: new Date().toISOString(), expires_at: newExpiresAt.toISOString()
      });
    }

    return res.status(200).json({ paid: true, extended_until: newExpiresAt.toISOString() });
  } catch (error) {
    console.error("Unhandled payos-verify error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ============================================================================
// 7. CRYPTO VERIFY
// ============================================================================
app.post('/api/crypto-verify', async (req, res) => {
  try {
    const { txHash, email } = req.body;
    if (!txHash || !email) return res.status(400).json({ error: "Missing txHash or email" });

    // Ensure tx not processed
    const { data: existingTx } = await supabase.from("crypto_orders").select("*").eq("tx_hash", txHash).single();
    if (existingTx) return res.status(400).json({ error: "Transaction already processed", verified: false });

    // Validate with Ethers via BSC Public RPC
    const provider = new ethers.JsonRpcProvider(BSC_RPC_URL);
    const tx = await provider.getTransaction(txHash);
    const receipt = await provider.getTransactionReceipt(txHash);

    if (!tx || !receipt) return res.status(400).json({ error: "Tx not found on BSC network", verified: false });
    if (receipt.status !== 1) return res.status(400).json({ error: "Tx failed on chain", verified: false });

    // Verify it's interacting with USDT Contract
    if (tx.to?.toLowerCase() !== REQUIRED_USDT_ADDR) {
      return res.status(400).json({ error: "Transaction is not directed to the USDT contract", verified: false });
    }

    // Verify method is transfer (0xa9059cbb)
    const methodId = tx.data.substring(0, 10).toLowerCase();
    if (methodId !== "0xa9059cbb") {
      return res.status(400).json({ error: "Transaction is not a standard transfer", verified: false });
    }

    // Extract 'to' address and 'value' from ABI 
    const abiCoder = new ethers.AbiCoder();
    const decoded = abiCoder.decode(["address", "uint256"], "0x" + tx.data.substring(10));
    const recipient = decoded[0].toLowerCase();
    const amount = decoded[1]; // in wei (18 decimals for BSC USDT usually)

    if (recipient !== VERIFY_WALLET) {
      return res.status(400).json({ error: "Transaction recipient does not match system wallet", verified: false });
    }

    // Minimum 1 USDT = 1000000000000000000
    if (amount < 1000000000000000000n) {
      return res.status(400).json({ error: "Transaction amount is less than 1 USDT", verified: false });
    }

    // Add to specific database table
    await supabase.from("crypto_orders").insert({ tx_hash: txHash, email: email, status: "VERIFIED" });
    
    // Grant license
    const { data: cl } = await supabase.from("licenses").select("*").eq("activated_by", email).single();
    let newExpiresAt = new Date();
    if (cl && cl.expires_at) {
      let currentExp = new Date(cl.expires_at);
      newExpiresAt = currentExp > newExpiresAt ? currentExp : newExpiresAt;
      newExpiresAt.setMonth(newExpiresAt.getMonth() + 1);
      await supabase.from("licenses").update({ expires_at: newExpiresAt.toISOString() }).eq("activated_by", email);
    } else {
      newExpiresAt.setMonth(newExpiresAt.getMonth() + 2);
      await supabase.from("licenses").insert({
        key: 'KEY-' + Math.floor(Math.random()*1000000), activated_by: email, activated_at: new Date().toISOString(), expires_at: newExpiresAt.toISOString()
      });
    }

    return res.status(200).json({ success: true, verified: true, extended_until: newExpiresAt.toISOString() });
  } catch (error) {
    console.error("Unhandled crypto-verify error:", error);
    return res.status(500).json({ error: "Invalid tx or node error", verified: false });
  }
});

// START
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Mail Merge Backend running on http://0.0.0.0:${PORT}`);
  console.log(`Test Health: http://localhost:${PORT}/api/health`);
});
