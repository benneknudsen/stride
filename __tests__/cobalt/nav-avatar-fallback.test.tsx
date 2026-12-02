/** @vitest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(""),
  useRouter: () => ({ refresh: vi.fn() }),
}));

import { NavBar } from "@/components/cobalt/NavBar";

// jsdom has no matchMedia; useIsDesktop and Motion's useReducedMotion probe it.
Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: (query: string) => ({
    matches: query.includes("min-width"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }),
});

const AVATAR = "https://dgalywyr863hv.cloudfront.net/pictures/athletes/1/1/1/medium.jpg";

// Issue #369: an avatar URL the optimizer cannot serve (dead CDN host, 404)
// must not leave a broken-image icon in the circle — the initial is the
// fallback, both when there is no image and when the image itself errors.
describe("NavBar avatar fallback (#369)", () => {
  const desktop = () => screen.getByTestId("nav-account-desktop");

  test("renders the avatar image when it loads", () => {
    render(<NavBar userName="Benne" userImage={AVATAR} />);

    expect(within(desktop()).getByRole("img", { name: "Benne" })).toBeTruthy();
  });

  test("falls back to the initial when the avatar errors", () => {
    render(<NavBar userName="Benne" userImage={AVATAR} />);
    const image = within(desktop()).getByRole("img", { name: "Benne" });

    fireEvent.error(image);

    expect(within(desktop()).queryByRole("img", { name: "Benne" })).toBeNull();
    expect(within(desktop()).getByText("B")).toBeTruthy();
  });

  test("shows the initial directly when there is no avatar", () => {
    render(<NavBar userName="Benne" />);

    expect(within(desktop()).queryByRole("img", { name: "Benne" })).toBeNull();
    expect(within(desktop()).getByText("B")).toBeTruthy();
  });

  test("clears a previous failure when the avatar URL changes", () => {
    const { rerender } = render(<NavBar userName="Benne" userImage={AVATAR} />);
    fireEvent.error(within(desktop()).getByRole("img", { name: "Benne" }));

    rerender(<NavBar userName="Benne" userImage={`${AVATAR}?v=2`} />);

    expect(within(desktop()).getByRole("img", { name: "Benne" })).toBeTruthy();
  });
});
