import { z } from "zod";

/** Validator context limit (`projects.validatorMaxTodos`): todos per validator session. */
export const MIN_VALIDATOR_MAX_TODOS = 1;
export const MAX_VALIDATOR_MAX_TODOS = 50;
export const DEFAULT_VALIDATOR_MAX_TODOS = 2;

export const validatorMaxTodosSchema = z
  .number()
  .int()
  .min(MIN_VALIDATOR_MAX_TODOS)
  .max(MAX_VALIDATOR_MAX_TODOS);
