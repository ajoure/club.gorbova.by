import { CourseHeader } from "@/components/course/CourseHeader";
import { CourseFooter } from "@/components/course/CourseFooter";
import { CloseYearPricing } from "@/components/close-year/CloseYearPricing";

export default function CloseYear() {
  return (
    <div className="min-h-screen bg-background">
      <CourseHeader />
      <main>
        <CloseYearPricing />
      </main>
      <CourseFooter />
    </div>
  );
}
