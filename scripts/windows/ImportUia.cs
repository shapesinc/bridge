// Build step only, never shipped: writes the interop assembly for Windows' own
// UI Automation type library, so no hand-copied interface can drift from it.
// The managed System.Windows.Automation client can't turn AutoSetFocus off,
// and with it on, acting on a background window pulls that window forward.
using System;
using System.IO;
using System.Reflection;
using System.Reflection.Emit;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

internal static class ImportUia {
    [DllImport("oleaut32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    private static extern void LoadTypeLibEx(string file, int kind, out ITypeLib library);
    private sealed class Sink : ITypeLibImporterNotifySink {
        public void ReportEvent(ImporterEventKind kind, int code, string message) { }
        public Assembly ResolveRef(object library) { throw new InvalidOperationException("Unexpected type library reference."); }
    }
    public static int Main(string[] args) {
        string output = Path.GetFullPath(args[0]);
        ITypeLib library;
        LoadTypeLibEx(Path.Combine(Environment.SystemDirectory, "UIAutomationCore.dll"), 2, out library); // REGKIND_NONE
        Directory.SetCurrentDirectory(Path.GetDirectoryName(output));
        AssemblyBuilder built = new TypeLibConverter().ConvertTypeLibToAssembly(library, Path.GetFileName(output),
            TypeLibImporterFlags.None, new Sink(), null, null, "UIA", new Version(1, 0));
        built.Save(Path.GetFileName(output));
        return 0;
    }
}
