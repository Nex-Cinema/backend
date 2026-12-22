import crypto from 'crypto';

const GMT7_OFFSET_MS = 7 * 60 * 60 * 1000;

/**
 * Formats a Date as VNPay YYYYMMDDHHmmss explicitly in GMT+7 (UTC+7),
 * independent of the host machine's local timezone.
 */
export const formatVNPayDateGmt7 = (date: Date): string => {
  const gmt7Date = new Date(date.getTime() + GMT7_OFFSET_MS);
  const pad = (value: number) => value.toString().padStart(2, '0');
  return [
    gmt7Date.getUTCFullYear(),
    pad(gmt7Date.getUTCMonth() + 1),
    pad(gmt7Date.getUTCDate()),
    pad(gmt7Date.getUTCHours()),
    pad(gmt7Date.getUTCMinutes()),
    pad(gmt7Date.getUTCSeconds()),
  ].join('');
};

/**
 * Normalizes a forwarded client address to the value expected by VNPay.
 */
export const normalizeIp = (ip?: string): string => {
  if (!ip || ip === '::1' || ip.includes('::ffff:127.0.0.1')) return '127.0.0.1';
  return ip.split(',')[0].trim().replace('::ffff:', '');
};

/**
 * Sorts and encodes VNPay parameters using application/x-www-form-urlencoded rules.
 */
export const sortVNPayParams = (params: Record<string, unknown>): Record<string, string> => {
  return Object.keys(params)
    .sort()
    .reduce<Record<string, string>>((result, key) => {
      const value = params[key];
      if (value !== undefined && value !== null && value !== '') {
        const encodedKey = encodeURIComponent(key).replace(/%20/g, '+');
        const encodedValue = encodeURIComponent(String(value)).replace(/%20/g, '+');
        result[encodedKey] = encodedValue;
      }
      return result;
    }, {});
};

/**
 * Serializes already encoded VNPay parameters without encoding them a second time.
 */
export const stringifyVNPayParams = (params: Record<string, string>): string => {
  return Object.entries(params)
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
};

export const buildVNPaySignData = (params: Record<string, unknown>): string => {
  return stringifyVNPayParams(sortVNPayParams(params));
};

export const generateVNPaySecureHash = (
  params: Record<string, unknown>,
  secret: string,
): string => {
  return crypto
    .createHmac('sha512', secret)
    .update(Buffer.from(buildVNPaySignData(params), 'utf-8'))
    .digest('hex');
};

export const verifyVNPaySignature = (
  queryParams: Record<string, unknown>,
  secret: string,
): boolean => {
  const receivedHash = queryParams.vnp_SecureHash;
  if (typeof receivedHash !== 'string' || !/^[a-fA-F0-9]{128}$/.test(receivedHash)) return false;

  const params = { ...queryParams };
  delete params.vnp_SecureHash;
  delete params.vnp_SecureHashType;

  const calculatedHash = generateVNPaySecureHash(params, secret);
  const receivedBuffer = Buffer.from(receivedHash, 'hex');
  const calculatedBuffer = Buffer.from(calculatedHash, 'hex');

  return receivedBuffer.length === calculatedBuffer.length
    && crypto.timingSafeEqual(receivedBuffer, calculatedBuffer);
};

export interface VNPayQueryDrRequestPayload {
  vnp_RequestId: string;
  vnp_Version: string;
  vnp_Command: 'querydr';
  vnp_TmnCode: string;
  vnp_TxnRef: string;
  vnp_OrderInfo: string;
  vnp_TransactionDate: string;
  vnp_CreateDate: string;
  vnp_IpAddr: string;
}

export interface VNPayQueryDrResponse {
  vnp_ResponseId?: string;
  vnp_Command?: string;
  vnp_ResponseCode?: string;
  vnp_Message?: string;
  vnp_TmnCode?: string;
  vnp_TxnRef?: string;
  vnp_Amount?: string;
  vnp_BankCode?: string;
  vnp_PayDate?: string;
  vnp_TransactionNo?: string;
  vnp_TransactionType?: string;
  vnp_TransactionStatus?: string;
  vnp_OrderInfo?: string;
  vnp_PromotionCode?: string;
  vnp_PromotionAmount?: string;
  vnp_SecureHash?: string;
}

export interface QueryVnpayTransactionParams {
  txnRef: string;
  transactionDate: Date;
  orderInfo: string;
  ipAddr?: string;
  tmnCode: string;
  hashSecret: string;
  apiUrl: string;
  requestId?: string;
  now?: Date;
}

/**
 * Builds the pipe-delimited request signature payload per VNPay v2.1.0 querydr spec.
 */
export const buildVNPayQueryDrRequestSignData = (
  payload: VNPayQueryDrRequestPayload,
): string => [
  payload.vnp_RequestId,
  payload.vnp_Version,
  payload.vnp_Command,
  payload.vnp_TmnCode,
  payload.vnp_TxnRef,
  payload.vnp_TransactionDate,
  payload.vnp_CreateDate,
  payload.vnp_IpAddr,
  payload.vnp_OrderInfo,
].join('|');

export const generateVNPayQueryDrRequestHash = (
  payload: VNPayQueryDrRequestPayload,
  secret: string,
): string => crypto
  .createHmac('sha512', secret)
  .update(Buffer.from(buildVNPayQueryDrRequestSignData(payload), 'utf-8'))
  .digest('hex');

/**
 * Builds the pipe-delimited response signature payload per VNPay v2.1.0 querydr spec.
 */
export const buildVNPayQueryDrResponseSignData = (
  response: VNPayQueryDrResponse,
): string => [
  response.vnp_ResponseId,
  response.vnp_Command,
  response.vnp_ResponseCode,
  response.vnp_Message,
  response.vnp_TmnCode,
  response.vnp_TxnRef,
  response.vnp_Amount,
  response.vnp_BankCode,
  response.vnp_PayDate,
  response.vnp_TransactionNo,
  response.vnp_TransactionType,
  response.vnp_TransactionStatus,
  response.vnp_OrderInfo,
  response.vnp_PromotionCode,
  response.vnp_PromotionAmount,
].map((value) => value ?? '').join('|');

export const verifyVNPayQueryDrSignature = (
  response: VNPayQueryDrResponse,
  secret: string,
): boolean => {
  const receivedHash = response.vnp_SecureHash;
  if (typeof receivedHash !== 'string' || !/^[a-fA-F0-9]{128}$/.test(receivedHash)) {
    return false;
  }

  const calculatedHash = crypto
    .createHmac('sha512', secret)
    .update(Buffer.from(buildVNPayQueryDrResponseSignData(response), 'utf-8'))
    .digest('hex');

  const receivedBuffer = Buffer.from(receivedHash, 'hex');
  const calculatedBuffer = Buffer.from(calculatedHash, 'hex');
  return receivedBuffer.length === calculatedBuffer.length
    && crypto.timingSafeEqual(receivedBuffer, calculatedBuffer);
};

/**
 * Queries VNPay Merchant WebAPI (`querydr`) and validates the response HMAC-SHA512 signature.
 */
export const queryVnpayTransaction = async (
  params: QueryVnpayTransactionParams,
): Promise<VNPayQueryDrResponse> => {
  const payload: VNPayQueryDrRequestPayload = {
    vnp_RequestId: params.requestId ?? crypto.randomUUID().replace(/-/g, ''),
    vnp_Version: '2.1.0',
    vnp_Command: 'querydr',
    vnp_TmnCode: params.tmnCode,
    vnp_TxnRef: params.txnRef,
    vnp_OrderInfo: params.orderInfo,
    vnp_TransactionDate: formatVNPayDateGmt7(params.transactionDate),
    vnp_CreateDate: formatVNPayDateGmt7(params.now ?? new Date()),
    vnp_IpAddr: normalizeIp(params.ipAddr),
  };

  const requestBody = {
    ...payload,
    vnp_SecureHash: generateVNPayQueryDrRequestHash(payload, params.hashSecret),
  };

  const response = await fetch(params.apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`VNPay querydr HTTP error: ${response.status}`);
  }

  const data = (await response.json()) as VNPayQueryDrResponse;
  if (!verifyVNPayQueryDrSignature(data, params.hashSecret)) {
    throw new Error('Invalid VNPay querydr response signature');
  }

  return data;
};
