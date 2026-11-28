// Walk the three check-in steps on any of the test DOM mocks.
export function submitStep(elements) {
  const form = elements.get('start-form');
  const event = { preventDefault() {} };
  return form.dispatch ? form.dispatch('submit', event) : form.listeners.get('submit')(event);
}

/** Details -> camera on -> continue -> Begin. Fields are filled only when values are given. */
export async function beginExam(elements, { name, roll, pin } = {}) {
  if (name !== undefined) elements.get('student-name').value = name;
  if (roll !== undefined) elements.get('roll-id').value = roll;
  if (pin !== undefined) elements.get('exam-pin').value = pin;
  for (let i = 0; i < 4; i += 1) {
    await submitStep(elements);
  }
}
