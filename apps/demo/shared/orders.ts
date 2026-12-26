/** Fictional orders for the demo store. Shared by the page and the server's lookup tool. */
export interface DemoOrder {
  orderId: string;
  email: string;
  item: string;
  total: number;
  status: 'processing' | 'shipped' | 'delivered';
  carrier?: string;
  eta?: string;
  deliveredOn?: string;
}

export const DEMO_ORDERS: DemoOrder[] = [
  { orderId: 'A1001', email: 'sam@example.com', item: 'Canvas weekender bag', total: 89, status: 'shipped', carrier: 'Parcelline', eta: '2026-12-29' },
  { orderId: 'A1002', email: 'sam@example.com', item: 'Ceramic pour-over set', total: 46, status: 'delivered', deliveredOn: '2026-12-20' },
  { orderId: 'A1003', email: 'lee@example.com', item: 'Wool throw blanket', total: 120, status: 'processing' },
];

export function findOrder(orderId: string): DemoOrder | undefined {
  return DEMO_ORDERS.find((order) => order.orderId === orderId.trim().toUpperCase());
}

export const REFUND_POLICY =
  'Refunds are accepted within 30 days of delivery. Damaged or wrong items are refunded in full, ' +
  'including shipping; other returns are refunded once the item is back with us.';
