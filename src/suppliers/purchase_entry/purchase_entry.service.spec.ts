import { PurchaseEntryService } from './purchase_entry.service';

describe('PurchaseEntryService.findBySupplier', () => {
  it('includes the current inventory quantity on the populated item', async () => {
    const entries = [
      {
        items: [
          {
            quantity: 4,
            item: {
              name: 'Paracetamol',
              generic: 'Acetaminophen',
              hsnCode: '3004',
              sku: 'MED10001',
              unitPrice: 12,
              quantity: 40,
            },
          },
        ],
      },
    ];
    const exec = jest.fn().mockResolvedValue(entries);
    const populateItem = jest.fn().mockReturnValue({ exec });
    const populateSupplier = jest.fn().mockReturnValue({
      populate: populateItem,
    });
    const find = jest.fn().mockReturnValue({ populate: populateSupplier });
    const itemsService = { addBatchItems: jest.fn() };
    const service = new PurchaseEntryService(
      { find } as never,
      itemsService as never,
      {} as never,
    );

    const result = await service.findBySupplier('supplier-id');

    expect(find).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledWith({ supplier: 'supplier-id' });
    expect(populateSupplier).toHaveBeenCalledWith(
      'supplier',
      'name paymentTerms balance',
    );
    expect(populateItem).toHaveBeenCalledWith(
      'items.item',
      'name generic hsnCode sku unitPrice quantity',
    );
    expect(result).toEqual(entries);
    expect(result[0].items[0].quantity).toBe(4);
    expect(result[0].items[0].item.quantity).toBe(40);
    expect(itemsService.addBatchItems).not.toHaveBeenCalled();
  });
});
