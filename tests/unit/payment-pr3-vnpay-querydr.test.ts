import crypto from 'crypto';
import {
  buildVNPayQueryDrRequestSignData,
  buildVNPayQueryDrResponseSignData,
  generateVNPayQueryDrRequestHash,
  queryVnpayTransaction,
  verifyVNPayQueryDrSignature,
  type VNPayQueryDrRequestPayload,
  type VNPayQueryDrResponse,
} from '../../src/utils/vnpay.util';

const TEST_SECRET = 'vnpay-querydr-unit-test-secret';

const signQueryDrResponse = (response: VNPayQueryDrResponse, secret = TEST_SECRET): VNPayQueryDrResponse => {
  const hash = crypto
    .createHmac('sha512', secret)
    .update(Buffer.from(buildVNPayQueryDrResponseSignData(response), 'utf-8'))
    .digest('hex');
  return { ...response, vnp_SecureHash: hash };
};

describe('PR P3 VNPay querydr helpers', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('builds pipe-delimited request sign data and computes valid HMAC-SHA512 hash', () => {
    const payload: VNPayQueryDrRequestPayload = {
      vnp_RequestId: 'req123',
      vnp_Version: '2.1.0',
      vnp_Command: 'querydr',
      vnp_TmnCode: 'TMN001',
      vnp_TxnRef: 'txn-001',
      vnp_OrderInfo: 'Truy van giao dich',
      vnp_TransactionDate: '20260615100000',
      vnp_CreateDate: '20260615100500',
      vnp_IpAddr: '127.0.0.1',
    };

    const signData = buildVNPayQueryDrRequestSignData(payload);
    expect(signData).toBe(
      'req123|2.1.0|querydr|TMN001|txn-001|20260615100000|20260615100500|127.0.0.1|Truy van giao dich',
    );
    const expected = crypto
      .createHmac('sha512', TEST_SECRET)
      .update(Buffer.from(signData, 'utf-8'))
      .digest('hex');
    expect(generateVNPayQueryDrRequestHash(payload, TEST_SECRET)).toBe(expected);
  });

  it('verifies valid querydr response signature and rejects tampered or malformed hashes', () => {
    const signed = signQueryDrResponse({
      vnp_ResponseId: 'resp-1',
      vnp_Command: 'querydr',
      vnp_ResponseCode: '00',
      vnp_Message: 'Success',
      vnp_TmnCode: 'TMN001',
      vnp_TxnRef: 'txn-001',
      vnp_Amount: '8000000',
      vnp_BankCode: 'NCB',
      vnp_PayDate: '20260615100100',
      vnp_TransactionNo: '14000001',
      vnp_TransactionType: '01',
      vnp_TransactionStatus: '00',
      vnp_OrderInfo: 'Truy van',
    });

    expect(verifyVNPayQueryDrSignature(signed, TEST_SECRET)).toBe(true);
    expect(verifyVNPayQueryDrSignature({ ...signed, vnp_Amount: '1000000' }, TEST_SECRET)).toBe(false);
    expect(verifyVNPayQueryDrSignature({ ...signed, vnp_SecureHash: 'bad-hash' }, TEST_SECRET)).toBe(false);
    expect(verifyVNPayQueryDrSignature({ ...signed, vnp_SecureHash: undefined }, TEST_SECRET)).toBe(false);
  });

  it('sends signed GMT+7 querydr request and returns verified response', async () => {
    const signedResponse = signQueryDrResponse({
      vnp_ResponseId: 'resp-ok',
      vnp_Command: 'querydr',
      vnp_ResponseCode: '00',
      vnp_Message: 'Success',
      vnp_TmnCode: 'TMN001',
      vnp_TxnRef: 'txn-001',
      vnp_Amount: '7500000',
      vnp_TransactionStatus: '00',
      vnp_OrderInfo: 'Truy van giao dich txn-001',
    });

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => signedResponse,
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await queryVnpayTransaction({
      txnRef: 'txn-001',
      transactionDate: new Date('2026-06-15T00:00:00.000Z'),
      now: new Date('2026-06-15T00:05:00.000Z'),
      orderInfo: 'Truy van giao dich txn-001',
      ipAddr: '::ffff:127.0.0.1',
      tmnCode: 'TMN001',
      hashSecret: TEST_SECRET,
      apiUrl: 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
      requestId: 'fixed-req-id',
    });

    expect(result.vnp_TransactionStatus).toBe('00');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sentBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sentBody.vnp_TransactionDate).toBe('20260615070000');
    expect(sentBody.vnp_CreateDate).toBe('20260615070500');
    expect(sentBody.vnp_IpAddr).toBe('127.0.0.1');
    expect(sentBody.vnp_Command).toBe('querydr');
    expect(sentBody.vnp_SecureHash).toMatch(/^[a-f0-9]{128}$/);
  });

  it('rejects HTTP errors and invalid response signatures from VNPay querydr', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 502,
    }) as unknown as typeof fetch;

    await expect(
      queryVnpayTransaction({
        txnRef: 'txn-001',
        transactionDate: new Date('2026-06-15T00:00:00.000Z'),
        orderInfo: 'Test',
        tmnCode: 'TMN001',
        hashSecret: TEST_SECRET,
        apiUrl: 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
      }),
    ).rejects.toThrow('VNPay querydr HTTP error: 502');

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '00',
        vnp_SecureHash: 'f'.repeat(128),
      }),
    }) as unknown as typeof fetch;

    await expect(
      queryVnpayTransaction({
        txnRef: 'txn-001',
        transactionDate: new Date('2026-06-15T00:00:00.000Z'),
        orderInfo: 'Test',
        tmnCode: 'TMN001',
        hashSecret: TEST_SECRET,
        apiUrl: 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
      }),
    ).rejects.toThrow('Invalid VNPay querydr response signature');
  });
});
