// The launcher behind fake-executable.mjs on Windows: `<script>.exe` runs `node <script>` with the
// arguments it was given, relaying the standard streams so that node needs no console window.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading;

static class FakeExecutable {
  static int Main() {
    string self = Assembly.GetExecutingAssembly().Location;
    string script = self.Substring(0, self.Length - ".exe".Length);
    string commandLine = Environment.CommandLine;
    int end = commandLine.StartsWith("\"") ? commandLine.IndexOf('"', 1) + 1 : commandLine.IndexOf(' ');
    string arguments = end < 0 ? "" : commandLine.Substring(end);
    ProcessStartInfo node = new ProcessStartInfo(NodeInstall.Path, "\"" + script + "\"" + arguments);
    node.UseShellExecute = false;
    node.CreateNoWindow = true;
    node.RedirectStandardInput = true;
    node.RedirectStandardOutput = true;
    node.RedirectStandardError = true;
    using (Process child = Process.Start(node)) {
      Thread input = Relay(Console.OpenStandardInput(), child.StandardInput.BaseStream);
      Thread output = Relay(child.StandardOutput.BaseStream, Console.OpenStandardOutput());
      Thread error = Relay(child.StandardError.BaseStream, Console.OpenStandardError());
      child.WaitForExit();
      output.Join();
      error.Join();
      return child.ExitCode;
    }
  }

  static Thread Relay(Stream from, Stream to) {
    Thread thread = new Thread(() => {
      byte[] buffer = new byte[4096];
      try {
        for (int read; (read = from.Read(buffer, 0, buffer.Length)) > 0; to.Flush()) to.Write(buffer, 0, read);
        to.Close();
      } catch (IOException) {
        // The other end is gone.
      }
    });
    thread.IsBackground = true; // node may exit while its stdin relay is still waiting.
    thread.Start();
    return thread;
  }
}
