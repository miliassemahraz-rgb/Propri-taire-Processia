import { greet } from 'tiny-lib';

export function hello(name) {
  return greet(name.trim());
}
