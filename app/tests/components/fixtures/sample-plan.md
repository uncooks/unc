# Plan: Add validation to the checkout flow

## Context

We need to add validation to the checkout flow. Today we already
Validate the country we ship to in a couple of ad-hoc places, but the
cart itself accepts any input and forwards it to the payment provider.

## Solution

Introduce a validation layer in front of the payment provider and surface
field errors in the UI.

## Execution

1. Backend validation
   - Add a `validateCart` guard that rejects an empty cart.
   - Add address validation:
     - Validate the postal code against the country format.
     - Validate the country we ship to
     - Reject PO boxes for express shipping.
   - Return a structured error map keyed by field.
2. Frontend wiring
   - Show inline field errors returned by the backend.
   - Disable the **Pay now** button while validation is pending.
3. Tests
   - Unit-test each guard in isolation.
