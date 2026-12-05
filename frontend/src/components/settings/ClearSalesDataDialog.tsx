'use client';

import { useEffect, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { MasterPinPrompt } from './MasterPinPrompt';
import { Eraser } from 'lucide-react';
import { useTranslations } from 'use-intl';
import api from '@/lib/api';

const CONFIRM_PHRASE = 'CLEAR';

interface SalesDataCounts {
  orders: number;
  bills: number;
  refunds: number;
  cashClosures: number;
}

interface ClearSalesDataDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: (cleared: SalesDataCounts) => void;
}

export function ClearSalesDataDialog({ open, onOpenChange, onSuccess }: ClearSalesDataDialogProps) {
  const t = useTranslations('settings');
  const tCommon = useTranslations('common');
  const [phrase, setPhrase] = useState('');
  const [showPinPrompt, setShowPinPrompt] = useState(false);
  const [counts, setCounts] = useState<SalesDataCounts | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    api.get('/db-tools/clear-sales/impact')
      .then((res) => { if (active) setCounts(res.data.counts); })
      .catch(() => { if (active) setCounts(null); });
    return () => { active = false; };
  }, [open]);

  const close = () => {
    setPhrase('');
    setShowPinPrompt(false);
    onOpenChange(false);
  };

  const handlePinSubmit = async (pin: string) => {
    try {
      const { data } = await api.post('/db-tools/clear-sales', { master_pin: pin, confirmation_phrase: CONFIRM_PHRASE });
      close();
      onSuccess(data.cleared);
      return { success: true };
    } catch {
      return { success: false, error: t('clearSalesFailed') };
    }
  };

  return (
    <>
      <Dialog open={open && !showPinPrompt} onOpenChange={(next) => !next && close()}>
        <DialogContent className="sm:max-w-md" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-amber-600">
              <Eraser size={18} />
              {t('clearSalesTitle')}
            </DialogTitle>
            <DialogDescription className="space-y-2 pt-2 text-start">
              <span className="block">{t('clearSalesDialogBody')}</span>
              <span className="block">{t('clearSalesExpenses')}</span>
              <span className="block">{t('clearSalesDialogKeeps')}</span>
              {counts && (
                <span className="block font-medium text-foreground">
                  {t('clearSalesCounts', { orders: counts.orders, bills: counts.bills, refunds: counts.refunds, closures: counts.cashClosures })}
                </span>
              )}
              <span className="block font-medium text-foreground">{t('initializeDialogBackup')}</span>
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <Label htmlFor="clear-sales-confirm">{t('initializeTypeConfirm', { phrase: CONFIRM_PHRASE })}</Label>
            <Input
              id="clear-sales-confirm"
              value={phrase}
              onChange={(e) => setPhrase(e.target.value)}
              placeholder={CONFIRM_PHRASE}
              autoFocus
            />
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={close}>{tCommon('cancel')}</Button>
            <Button variant="destructive" disabled={phrase !== CONFIRM_PHRASE} onClick={() => setShowPinPrompt(true)}>
              {tCommon('continue')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <MasterPinPrompt
        open={open && showPinPrompt}
        mode="verify"
        title={t('masterPin')}
        description={t('clearSalesMasterPinPrompt')}
        onCancel={() => setShowPinPrompt(false)}
        onSubmit={handlePinSubmit}
      />
    </>
  );
}
