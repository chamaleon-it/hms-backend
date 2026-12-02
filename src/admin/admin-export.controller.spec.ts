import { AdminController } from './admin.controller';

describe('AdminController category CSV', () => {
  it('streams pharmacy, reception, and procedure exports through the billing service', async () => {
    const writeAccountantCategoryCsv = jest.fn().mockResolvedValue(undefined);
    const controller = new AdminController(
      {} as never,
      {
        writeAccountantCategoryCsv,
      } as never,
    );

    for (const category of ['pharmacy', 'reception', 'procedure'] as const) {
      const res = { headersSent: false, end: jest.fn() };
      const query = { category };
      await controller.exportBillingCsv(query, res as never);
      expect(writeAccountantCategoryCsv).toHaveBeenCalledWith(query, res);
    }
  });

  it('ends a started download when the stream fails', async () => {
    const writeAccountantCategoryCsv = jest
      .fn()
      .mockRejectedValue(new Error('cursor failed'));
    const controller = new AdminController(
      {} as never,
      {
        writeAccountantCategoryCsv,
      } as never,
    );
    const res = { headersSent: true, end: jest.fn() };

    await controller.exportBillingCsv(
      { category: 'pharmacy' } as never,
      res as never,
    );

    expect(res.end).toHaveBeenCalled();
  });
});
