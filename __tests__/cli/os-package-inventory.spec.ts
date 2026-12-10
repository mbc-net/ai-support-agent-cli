import { parseInstalledOsPackages, parseRunningOs } from "../../src/cli/os-package-inventory";

it("preserves RPM epoch, architecture, version and vendor release", () => {
  expect(
    parseInstalledOsPackages("libexample\t1\t2.3.4\t5.vendor\tx86_64\n", "rpm"),
  ).toEqual([
    {
      name: "libexample",
      arch: "x86_64",
      epoch: 1,
      version: "2.3.4",
      release: "5.vendor",
    },
  ]);
});

it("separates the Debian revision and keeps only installed packages", () => {
  const output = [
    "ii \tlibexample\t2:3.4.5-1+deb12u1\tamd64",
    "rc \tremoved\t1.0\tall",
    "hi \theld\t1.2\tall",
  ].join("\n");
  expect(parseInstalledOsPackages(output, "dpkg")).toEqual([
    {
      name: "libexample",
      arch: "amd64",
      epoch: 2,
      version: "3.4.5",
      release: "1+deb12u1",
    },
    { name: "held", arch: "all", epoch: 0, version: "1.2", release: "" },
  ]);
});

it("identifies the running kernel independently of the installed package list", () => {
  const osRelease = 'NAME="Debian GNU/Linux"\nID=debian\nVERSION_ID="12"\n';
  expect(
    parseRunningOs(
      osRelease,
      "x86_64",
      "6.1.0-30-amd64",
      "#1 SMP distro-build-1",
    ),
  ).toEqual({
    distributionId: "debian",
    distributionVersion: "12",
    architecture: "x86_64",
    kernelRelease: "6.1.0-30-amd64",
    kernelVersion: "#1 SMP distro-build-1",
  });
  expect(() => parseRunningOs("ID=debian", "x86_64", "6.1", "#1")).toThrow();
});
