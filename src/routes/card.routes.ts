import { Router } from 'express';
import {
  addPayment,
  cardChoices,
  cardDates,
  cardsDue,
  createCard,
  deletePayment,
  getBill,
  getCard,
  listCards,
  removeCard,
  removedCards,
  restoreCard,
  restorePayment,
  sameBill,
  setBillAmount,
  updateCard,
  updatePayment,
} from '../controllers/card.controller';
import { asyncHandler } from '../middleware/async-handler';
import { objectIdParam } from '../middleware/object-id-param';
import { validate } from '../middleware/validate';
import { billAmountSchema, cardDatesSchema, cardPaymentSchema, cardSchema, newCardSchema, sameBillSchema } from '../validators/card.schema';

/** v26.0 (R122, design §81.4): every route is the card owner's; the controller answers 404 to anyone else. */
export const cardRouter = Router();
cardRouter.param('id', objectIdParam);
cardRouter.param('billId', objectIdParam);
cardRouter.param('paymentId', objectIdParam);

cardRouter.get('/', asyncHandler(listCards));
cardRouter.get('/choices', asyncHandler(cardChoices));
cardRouter.get('/due', asyncHandler(cardsDue));
cardRouter.get('/same-bill', validate(sameBillSchema, 'query'), asyncHandler(sameBill));
cardRouter.get('/removed', asyncHandler(removedCards));
cardRouter.post('/', validate(newCardSchema), asyncHandler(createCard));
cardRouter.get('/:id', asyncHandler(getCard));
cardRouter.put('/:id', validate(cardSchema), asyncHandler(updateCard));
cardRouter.delete('/:id', asyncHandler(removeCard));
cardRouter.post('/:id/restore', asyncHandler(restoreCard));
cardRouter.get('/:id/dates', validate(cardDatesSchema, 'query'), asyncHandler(cardDates));
cardRouter.get('/:id/bills/:billId', asyncHandler(getBill));
cardRouter.put('/:id/bills/:billId', validate(billAmountSchema), asyncHandler(setBillAmount));
cardRouter.post('/:id/payments', validate(cardPaymentSchema), asyncHandler(addPayment));
cardRouter.put('/:id/payments/:paymentId', validate(cardPaymentSchema), asyncHandler(updatePayment));
cardRouter.delete('/:id/payments/:paymentId', asyncHandler(deletePayment));
cardRouter.post('/:id/payments/:paymentId/restore', asyncHandler(restorePayment));
